/** Two projects so `make test` stays fast and Docker-free, while `make test-int` hits DynamoDB Local. */
module.exports = {
  collectCoverageFrom: ['src/**/*.ts'],
  coverageThreshold: { global: { lines: 85 } },
  projects: [
    {
      displayName: 'unit',
      preset: 'ts-jest',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/unit/**/*.test.ts'],
      setupFiles: ['<rootDir>/test/setup-env.ts'],
    },
    {
      displayName: 'integration',
      preset: 'ts-jest',
      testEnvironment: 'node',
      testMatch: ['<rootDir>/test/integration/**/*.test.ts'],
      setupFiles: ['<rootDir>/test/setup-env.ts'],
      setupFilesAfterEnv: ['<rootDir>/test/integration/timeout.ts'],
    },
  ],
};
