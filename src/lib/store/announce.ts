// Tells the league's Discord about a purchase made on the site.
// TODO(phase 4): post it in the new purchases channel in the Store category (the bot posts every purchase there, whether it was made on
// the site or with /store). Until that channel exists this does nothing, so a purchase on the site is only in UnbelievaBoat's inventory
// and balance, in store_purchases, and on the store tracker's chart.
export type PurchaseNotice = { leagueId: string; discordId: string; itemKey: string; price: number; balance?: number; at: string };

export async function announcePurchase(notice: PurchaseNotice): Promise<void> {
  void notice;
}
