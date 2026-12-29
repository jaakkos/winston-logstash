module.exports = {
  presets: [
    '@babel/preset-typescript',
    ['@babel/preset-env', {modules: 'commonjs'}],
  ],
  targets: 'node 18',
};
