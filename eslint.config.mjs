import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import tseslint from 'typescript-eslint';
import globals from 'globals';

// Rules carried over from eslint-config-google@0.14.0, which is unmaintained
// and only worked through the eslintrc compatibility layer. Its formatting
// rules (deprecated in ESLint core) now come from @stylistic/eslint-plugin;
// no-new-object and no-new-symbol use their non-deprecated replacements.
// Google rules this project already switched off are left out.
const googleStyle = {
  plugins: {
    '@stylistic': stylistic,
  },
  rules: {
    // Possible problems and best practices
    'no-cond-assign': 'off',
    'curly': ['error', 'multi-line'],
    'guard-for-in': 'error',
    'no-caller': 'error',
    'no-extend-native': 'error',
    'no-extra-bind': 'error',
    'no-multi-str': 'error',
    'no-new-wrappers': 'error',
    'no-throw-literal': 'error',
    'no-with': 'error',
    'prefer-promise-reject-errors': 'error',
    'camelcase': ['error', {properties: 'never'}],
    'new-cap': 'error',
    'no-array-constructor': 'error',
    'no-object-constructor': 'error',
    'no-new-native-nonconstructor': 'error',
    'one-var': ['error', {var: 'never', let: 'never', const: 'never'}],
    'no-var': 'error',
    'prefer-rest-params': 'error',
    'prefer-spread': 'error',

    // Formatting
    '@stylistic/arrow-parens': ['error', 'always'],
    '@stylistic/block-spacing': ['error', 'never'],
    '@stylistic/brace-style': 'error',
    '@stylistic/comma-dangle': ['error', 'always-multiline'],
    '@stylistic/comma-spacing': 'error',
    '@stylistic/comma-style': 'error',
    '@stylistic/computed-property-spacing': 'error',
    '@stylistic/eol-last': 'error',
    '@stylistic/generator-star-spacing': ['error', 'after'],
    '@stylistic/indent': ['error', 2, {SwitchCase: 1}],
    '@stylistic/key-spacing': 'error',
    '@stylistic/keyword-spacing': 'error',
    '@stylistic/linebreak-style': 'error',
    // No spaces inside [] and {} (replaces array-bracket-spacing and
    // object-curly-spacing, deprecated in @stylistic 6).
    '@stylistic/list-style': ['error', {
      singleLine: {spacing: 'never'},
      overrides: {
        '()': 'off',
        '<>': 'off',
        '{}': {singleLine: {spacing: 'never'}},
      },
    }],
    '@stylistic/no-mixed-spaces-and-tabs': 'error',
    '@stylistic/no-multi-spaces': 'error',
    '@stylistic/no-multiple-empty-lines': ['error', {max: 2}],
    '@stylistic/no-tabs': 'error',
    '@stylistic/no-trailing-spaces': 'error',
    '@stylistic/operator-linebreak': ['error', 'after'],
    '@stylistic/padded-blocks': ['error', 'never'],
    '@stylistic/quote-props': ['error', 'consistent'],
    '@stylistic/quotes': ['error', 'single', {allowTemplateLiterals: 'always'}],
    '@stylistic/rest-spread-spacing': 'error',
    '@stylistic/semi': 'error',
    '@stylistic/semi-spacing': 'error',
    '@stylistic/space-before-blocks': 'error',
    '@stylistic/space-before-function-paren': ['error', {
      asyncArrow: 'always',
      anonymous: 'never',
      named: 'never',
    }],
    '@stylistic/spaced-comment': ['error', 'always'],
    '@stylistic/switch-colon-spacing': 'error',
    '@stylistic/yield-star-spacing': ['error', 'after'],
  },
};

export default tseslint.config(
  {
    ignores: [
      'node_modules/**',
      '.parcel-cache/**',
      'dist/**',
      'lib/**',
      'coverage/**',
      'test-bench/**',
      'package.json',
      'package-lock.json',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  googleStyle,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-unsafe-function-type': 'off',
      '@typescript-eslint/no-wrapper-object-types': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      'no-unused-vars': 'off',
      'no-control-regex': 'off',
      'prefer-const': 'off',
    },
  },
);
