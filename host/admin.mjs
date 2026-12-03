import { adminRequest } from "../cli/runtime.mjs";

const [action = "status", ...values] = process.argv.slice(2);
try {
  const result = await adminRequest(action, values.join(" "));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}
