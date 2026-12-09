// Worker-side rejections that just mean "this transport is already gone".
export function isClosedTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "InvalidStateError" ||
    /handler with ID .* not found|transport closed/i.test(err.message)
  );
}
