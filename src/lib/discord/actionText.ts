// The bot's admin actions (channels, payouts report) answer in plain text, done or not, so that a command can reply
// with it. The site's admin panel needs to know which it was.

/** Nothing to run it on, or another run has it. */
const NOT_NOW = /^(The (Markets|game) channels are already being updated|This league isn't linked|Link this league|This league doesn't bet|Markets aren't set up|Set up the Markets category first|Game channels aren't set up|No league data|There are no games|There's no game channel category|Only this season's)/;
/** It was tried and something didn't work. */
const FAILED = /^(Stopped:|Couldn't |Discord said |The bot needs |Deleted the channels, but couldn't )/;
/** A rebuild's answer goes on to the fill's own, which can be either of the above. */
const REBUILT = /^Deleted the old Markets category \([^)]*\) and rebuilt it\. /;

/** The HTTP status for one of those answers: 200 done, 409 not now, 500 failed. */
export function actionStatus(text: string): 200 | 409 | 500 {
  const rest = text.replace(REBUILT, "");
  return NOT_NOW.test(rest) ? 409 : FAILED.test(rest) ? 500 : 200;
}
