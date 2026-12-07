import { assertIsolatedTestTarget } from './db.js';

const testUrl = process.env.TEST_DATABASE_URL;
assertIsolatedTestTarget(testUrl);
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;
