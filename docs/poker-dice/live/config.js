// The Supabase project that holds the shared game. Both values are on the
// project's dashboard under Project Settings → API.
//
// They are public by design: every visitor's browser receives them, and the
// database decides what a visitor may do (see supabase/poker-dice.sql). Use the
// anon / publishable key only — never the service_role or secret key, which
// would let anyone bypass those rules.
window.POKER_DICE_SUPABASE = {
  url: 'https://yixfktdoriqndgzgdbfo.supabase.co',
  key: 'sb_publishable_XaJ6Bp_MxkHGKJivxM3WRw_V0R-nnMs',
};


