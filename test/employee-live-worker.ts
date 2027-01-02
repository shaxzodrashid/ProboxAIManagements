import { syntheticTransport } from "./employee-live-target";

const route = process.env.EMPLOYEE_LIVE_MODEL;
if (
  !route ||
  !process.env.EMPLOYEE_TEST_DATABASE_URL ||
  process.env.EMPLOYEE_TEST_DATABASE_URL !== process.env.DATABASE_URL ||
  !/^postgresql:\/\/employee_fixture:[a-f0-9]+@127\.0\.0\.1:\d+\/employee_test$/u.test(
    process.env.EMPLOYEE_TEST_DATABASE_URL,
  )
)
  throw new Error("Expected the isolated synthetic worker");
global.fetch = syntheticTransport(route, global.fetch, 4);
require("../src/employees/employee-worker.main");
