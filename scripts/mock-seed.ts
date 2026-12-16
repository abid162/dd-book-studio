export {};
process.env.MOCK_MODE ??= "true";
const { seedMockStorage } = await import("../src/server/mocks/seed");
const made = await seedMockStorage({ ifMissing: process.argv.includes("--if-missing") });
console.log(made ? "mock-storage seeded" : "mock-storage already present");
