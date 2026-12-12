// The driver rank table: the only place ranks are defined.
//
// - Thresholds are cumulative PlasmaTrack points (ETS2 + ATS, valid and
//   approved jobs only), so convoy and bonus points count. Owner's decision,
//   2026-12-12.
// - A driver holds the highest rank whose threshold they have reached.
// - Rank order is this array's order, never the role IDs' numeric order.
//   Epic (24) and Legendary (25) are out of numeric order on purpose.
// - The roles already exist in the Discord server. The bot only adds and
//   removes them; it never creates, renames or reorders roles.

export interface DriverRank {
  name: string;
  /** Cumulative points needed to hold this rank. */
  points: number;
  roleId: string;
}

export const DRIVER_RANKS: readonly DriverRank[] = Object.freeze([
  { name: 'Learner Driver', points: 0, roleId: '1581401645009600604' },
  { name: 'Probationary Driver', points: 50, roleId: '1581401535814963362' },
  { name: 'Graduated Driver', points: 150, roleId: '1581401407419056228' },
  { name: 'Novice Driver', points: 300, roleId: '1581401337533300888' },
  { name: 'Intern Driver', points: 500, roleId: '1581401185770934483' },
  { name: 'Apprentice Driver', points: 750, roleId: '1581401124844347523' },
  { name: 'Regular Driver', points: 1000, roleId: '1581401000504201336' },
  { name: 'Steady Driver', points: 1350, roleId: '1581400870916988988' },
  { name: 'Reliable Driver', points: 1750, roleId: '1581400671901585429' },
  { name: 'Experienced Driver', points: 2200, roleId: '1581397765408170004' },
  { name: 'Seasoned Driver', points: 2700, roleId: '1581397639491227690' },
  { name: 'Long-Haul Driver', points: 3250, roleId: '1581397436310622269' },
  { name: 'Road-Tested Driver', points: 3850, roleId: '1581397433194389584' },
  { name: 'Veteran Driver', points: 4500, roleId: '1581397265505845421' },
  { name: 'Senior Driver', points: 5250, roleId: '1581397177853542574' },
  { name: 'Expert Driver', points: 6000, roleId: '1581397088707813487' },
  { name: 'Master Driver', points: 6850, roleId: '1581396937913933884' },
  { name: 'Elite Driver', points: 7750, roleId: '1581396787951046686' },
  { name: 'Distinguished Driver', points: 8750, roleId: '1581396560254869555' },
  { name: 'Champion Driver', points: 9850, roleId: '1581396386988171327' },
  { name: 'Renowned Driver', points: 11000, roleId: '1581396226971009097' },
  { name: 'Famed Driver', points: 12250, roleId: '1581396176878444595' },
  { name: 'Heroic Driver', points: 13600, roleId: '1581396090685755452' },
  { name: 'Epic Driver', points: 15000, roleId: '1581395870836986026' },
  { name: 'Legendary Driver', points: 16500, roleId: '1581395871751217208' },
  { name: 'Grand Legendary Driver', points: 18250, roleId: '1581395734929080464' },
  { name: 'Ultra Legendary Driver', points: 20250, roleId: '1581395650686361600' },
  { name: 'Mythical Driver', points: 23000, roleId: '1581395577382371338' },
  { name: 'Grand Mythical Driver', points: 26500, roleId: '1581395446092529876' },
  { name: 'Ultra Mythical Driver', points: 31250, roleId: '1581395006827266188' },
].map((r) => Object.freeze(r)));
