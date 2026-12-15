# Connect a read-only API

Run `node --test test/example-adapter.test.ts`. The [bookmarks example](../test/example-adapter.test.ts) exercises the [HTTP client](../src/adapters/http.ts) with an injected transport.

1. Validate the query before sending it and encode it through URL parameters.
2. Pass a credential resolver to the HTTP client. Only the transport should see the resolved value.
3. Propagate cancellation and parse the returned JSON against the expected schema. Preserve the distinction between no matches and a failed request.
4. Add a malformed response to the fake transport. Check that it produces a controlled failure and the caller never receives a credential.

Once the adapter is covered, expose its smallest useful operation as a [tool](writing-a-tool.md).
