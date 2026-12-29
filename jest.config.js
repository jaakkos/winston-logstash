/** @type {import('jest').Config} */
module.exports = {
  // .ts files go through Babel (babel.config.js), like the published build.
  // Babel does not check types: `npm run typecheck` covers src/ and test/.
  transform: {'\\.[jt]s$': 'babel-jest'},
  testEnvironment: 'node',
};
