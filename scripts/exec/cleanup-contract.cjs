'use strict';

async function attemptCleanupSteps(steps) {
  const failures = [];
  for (const step of steps) {
    try { await step.run(); }
    catch (error) { failures.push({ name: step.name, error }); }
  }
  return failures;
}

function createCleanupAggregate(label, failures) {
  const error = new AggregateError(failures.map(item => item.error),
    `${label}: fallaron ${failures.length} pasos (${failures.map(item => item.name).join(', ')}).`);
  error.cleanupFailures = failures.map(item => ({
    name: item.name,
    message: item.error?.message || String(item.error)
  }));
  error.cleanupState = 'inspect-required';
  return error;
}

module.exports = { attemptCleanupSteps, createCleanupAggregate };
