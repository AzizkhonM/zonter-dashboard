/** Other websites must not answer for the visitor. Only browsers send this header. */
export function isFromAnotherSite(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  return site !== null && site !== "same-origin";
}
