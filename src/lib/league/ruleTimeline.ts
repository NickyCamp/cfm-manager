// The Rules page's season timeline is a grid of 26 columns: the offseason and the preseason 3 each, one per regular-season
// week, the playoffs 2. These are its grid lines. On its own so the browser's part of the page needn't load the rules code.
export const TIMELINE = { offseason: 1, preseason: 4, week: (n: number) => 6 + n, playoffs: 25, end: 27 } as const;
