import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'mockup/**',
      'business/**',
      'output/**',
      'scratch/**',
      '**/*.d.ts'
    ]
  },
  ...tseslint.configs.recommended,
  {
    files: ['apps/api/src/**/*.ts', 'packages/**/*.ts'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json', './apps/api/tsconfig.json']
      }
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@plataforma/ai-gateway',
              importNames: [
                'OpenAiProviderAdapter',
                'GeminiProviderAdapter',
                'DeepSeekProviderAdapter'
              ],
              message: 'Prohibido importar adaptadores de proveedor directamente en rutas. Usa AiGateway.'
            }
          ]
        }
      ]
    }
  }
);
