export default {
  displayName: 'nestjs-libraries',
  testEnvironment: 'node',
  transform: {
    '^.+\\.[tj]s$': [
      'ts-jest',
      { tsconfig: '<rootDir>/tsconfig.spec.json', diagnostics: false },
    ],
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  moduleNameMapper: {
    '^@gitroom/helpers/(.*)$': '<rootDir>/../helpers/src/$1',
    '^@gitroom/nestjs-libraries/(.*)$': '<rootDir>/src/$1',
  },
  coverageDirectory: '../../coverage/libraries/nestjs-libraries',
};
