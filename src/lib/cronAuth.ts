/** The answer that refuses a cron request, or null to go ahead. Only Vercel's cron has CRON_SECRET (it sends it as a
 *  Bearer token); a user agent is anyone's to claim, so without the secret set nothing runs. */
export function refuseCron(req: Request): Response | null {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    console.error("cron refused: CRON_SECRET is not set, so no scheduled job runs", new URL(req.url).pathname);
    return Response.json({ error: "Not set up." }, { status: 500 });
  }
  if (req.headers.get("authorization") !== `Bearer ${secret}`) return Response.json({ error: "Not allowed." }, { status: 401 });
  return null;
}
