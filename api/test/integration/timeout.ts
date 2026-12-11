// Integration tests talk to DynamoDB Local over the network; Jest's 5 s default (also applied to beforeAll, where
// tables are created) is too tight when the emulator's JVM pauses. Unit tests keep the strict default.
jest.setTimeout(60_000);
