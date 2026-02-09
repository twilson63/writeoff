import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Helpers: build mock judgment results
// ---------------------------------------------------------------------------

function makeScores(score) {
  return [
    { criterion: 'narrative', score, feedback: 'ok' },
    { criterion: 'structure', score, feedback: 'ok' },
    { criterion: 'audienceFit', score, feedback: 'ok' },
    { criterion: 'accuracy', score, feedback: 'ok' },
    { criterion: 'aiDetection', score, feedback: 'ok' },
  ];
}

function makeJudgment(score) {
  return {
    judgeModelId: 'judge-1',
    judgeFriendlyName: 'Judge 1',
    postModelId: 'writer-1',
    scores: makeScores(score),
    overallScore: score,
    overallScoreComputed: score,
    judgedAt: new Date(),
  };
}

function judgeResult(score) {
  return {
    judgments: [makeJudgment(score)],
    failures: [],
  };
}

// ---------------------------------------------------------------------------
// Module-level mocks (must be registered before dynamic import of flywheel)
// ---------------------------------------------------------------------------

// Call counter so tests can control judge return values per invocation
let judgeCallCount = 0;
let judgeResults = [];
let generateCallCount = 0;
let generateResults = [];

function resetMocks() {
  judgeCallCount = 0;
  judgeResults = [];
  generateCallCount = 0;
  generateResults = [];
}

// Resolve the path that flywheel.js uses for its imports.
// flywheel.js lives at dist/core/flywheel.js and does:
//   import { ... } from './judge.js'
//   import { ... } from '../providers/ai.js'
const __dirname = dirname(fileURLToPath(import.meta.url));
const distCore = resolve(__dirname, '..', 'dist', 'core');

// We need to mock the modules that flywheel.js imports.
// mock.module resolves specifiers relative to the module that calls it,
// so we pass fully-resolved file:// URLs.
const judgeModulePath = new URL(`file://${resolve(distCore, 'judge.js')}`).href;
const aiModulePath = new URL(`file://${resolve(distCore, '..', 'providers', 'ai.js')}`).href;

// Import the real computeOverallFromJudgments so our mock re-exports it.
const realJudge = await import(judgeModulePath);

mock.module(judgeModulePath, {
  namedExports: {
    computeOverallFromJudgments: realJudge.computeOverallFromJudgments,
    judgePostWithMultipleJudges: async (_judges, _post) => {
      const idx = judgeCallCount++;
      if (idx < judgeResults.length) return judgeResults[idx];
      return judgeResult(50); // fallback
    },
  },
});

mock.module(aiModulePath, {
  namedExports: {
    generate: async (_model, _sys, _user) => {
      const idx = generateCallCount++;
      if (idx < generateResults.length) return generateResults[idx];
      return 'Refined post content';
    },
  },
});

// Now import flywheel (will pick up mocked dependencies)
const { runFlywheel } = await import('../dist/core/flywheel.js');

// Shared fixtures
const writerModel = { provider: 'openrouter', modelId: 'writer-1', friendlyName: 'Writer' };
const judgeModels = [{ provider: 'openrouter', modelId: 'judge-1', friendlyName: 'Judge 1' }];

// =============================================================================
// Re-judge finalization tests
// =============================================================================

test('reJudgeFinal=true: re-judge improves score => finalScore and finalPost update', async () => {
  resetMocks();
  // Single iteration scores 60, then re-judge scores 90.
  judgeResults = [
    judgeResult(60), // iteration 1 judging
    judgeResult(90), // re-judge
  ];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 1,
    threshold: 95,
    reJudgeFinal: true,
    keepBest: true,
    patience: 0,
  });

  // Re-judge improved, so finalScore should be 90 and finalPost should match.
  assert.equal(session.finalScore, 90, 'finalScore should reflect re-judge score');
  assert.equal(session.bestScore, 90, 'bestScore should reflect re-judge');
  assert.equal(session.iterations.length, 2, 'should have original + re-judge iteration');
  assert.equal(session.bestIteration, 2, 'bestIteration should be the re-judge iteration');
  // finalPost content should be the original post (same content re-judged)
  assert.equal(session.finalPost.content, 'Original post');
});

test('reJudgeFinal=true: re-judge does not improve => stable selection', async () => {
  resetMocks();
  // Single iteration scores 80, re-judge scores 60 (worse).
  judgeResults = [
    judgeResult(80), // iteration 1 judging
    judgeResult(60), // re-judge (lower)
  ];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 1,
    threshold: 95,
    reJudgeFinal: true,
    keepBest: true,
    patience: 0,
  });

  // Re-judge was worse, keepBest=true so should pick iteration 1 (score 80).
  assert.equal(session.finalScore, 80, 'finalScore should stay at best pre-re-judge score');
  assert.equal(session.bestScore, 80, 'bestScore unchanged');
  assert.equal(session.bestIteration, 1, 'bestIteration stays at 1');
  assert.equal(session.iterations.length, 2, 'should still record re-judge iteration');
});

test('reJudgeFinal=false: behavior unchanged', async () => {
  resetMocks();
  // Two iterations: first scores 60, second scores 75.
  judgeResults = [
    judgeResult(60), // iteration 1
    judgeResult(75), // iteration 2
  ];
  generateResults = ['Refined post v2'];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 2,
    threshold: 95,
    reJudgeFinal: false,
    keepBest: true,
    patience: 0,
  });

  // No re-judge, keepBest=true, so best iteration wins.
  assert.equal(session.iterations.length, 2, 'two normal iterations');
  assert.equal(session.finalScore, 75, 'finalScore = best iteration score');
  assert.equal(session.bestIteration, 2);
  assert.equal(session.bestScore, 75);
});

test('keepBest=false + reJudgeFinal=true => last iteration (re-judge) selected', async () => {
  resetMocks();
  // Single iteration scores 80, re-judge scores 50 (worse).
  judgeResults = [
    judgeResult(80), // iteration 1
    judgeResult(50), // re-judge (worse)
  ];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 1,
    threshold: 95,
    reJudgeFinal: true,
    keepBest: false,
    patience: 0,
  });

  // keepBest=false => always picks last iteration, which is the re-judge iteration.
  assert.equal(session.finalScore, 50, 'finalScore should be last (re-judge) iteration score');
  assert.equal(session.iterations.length, 2);
  assert.equal(session.finalPost.content, 'Original post');
});

test('reJudgeFinal=true with multiple iterations: re-judge updates final selection', async () => {
  resetMocks();
  // 2 iterations: iter1=70, iter2=65 (regression), then re-judge of best (iter1) scores 85.
  judgeResults = [
    judgeResult(70), // iteration 1
    judgeResult(65), // iteration 2 (regression)
    judgeResult(85), // re-judge of best (iter 1 content)
  ];
  generateResults = ['Refined post v2'];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 2,
    threshold: 95,
    reJudgeFinal: true,
    keepBest: true,
    patience: 0,
  });

  // Re-judge scored highest, so finalScore should be 85.
  assert.equal(session.finalScore, 85, 'finalScore should reflect re-judge improvement');
  assert.equal(session.bestScore, 85);
  assert.equal(session.bestIteration, 3, 'bestIteration should be the re-judge iteration');
  assert.equal(session.iterations.length, 3, '2 normal + 1 re-judge');
  // Re-judged content should be from the best pre-re-judge iteration (iter 1 = original post)
  assert.equal(session.finalPost.content, 'Original post');
});

test('keepBest=false + reJudgeFinal=false => last normal iteration selected', async () => {
  resetMocks();
  // 2 iterations: iter1=80, iter2=60 (worse).
  judgeResults = [
    judgeResult(80), // iteration 1
    judgeResult(60), // iteration 2
  ];
  generateResults = ['Refined post v2'];

  const session = await runFlywheel({
    initialPost: 'Original post',
    writerModel,
    judgeModels,
    maxIterations: 2,
    threshold: 95,
    reJudgeFinal: false,
    keepBest: false,
    patience: 0,
  });

  // keepBest=false, no re-judge => last iteration wins.
  assert.equal(session.finalScore, 60, 'finalScore = last iteration');
  assert.equal(session.finalPost.content, 'Refined post v2');
  assert.equal(session.iterations.length, 2);
});
