# Add a read tool

Run `node --test test/example-tool.test.ts`. Open [the complete example](../test/example-tool.test.ts) beside the [registry](../src/tools/registry.ts).

1. In `registerDays`, give the tool a stable name and describe when to use it. Accept two dates through a strict Zod object and return one integer.
2. Declare the permitted surfaces and permission. The example is pure, has a short deadline and performs no external writes.
3. Register it on the fixture's installation. The scripted provider requests the function, reads the returned observation and answers with the number of days.
4. Change the date range and the expected result. Run the test again. Both tool visibility and the final answer should be checked.

For a write, define the action's authorization and recovery behavior first. Include a test where the remote service accepts the operation but the reply is lost.
