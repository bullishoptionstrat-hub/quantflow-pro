/**
 * Whether this process may generate simulated data at all.
 *
 * The backend has two generators: the simulated option-print feed (and the
 * boot-time backfill that runs it sixty times) and the dark-pool generator.
 * Both carry `source: 'simulation'`, both are excluded from the track record by
 * name, and both used to start on their own whenever no Tradier token was set.
 * So every keyless deployment showed a tape, a heat map and a dark-pool table
 * of invented prints, flagged per row but present by default.
 *
 * `SIMULATION_MODE` makes that a decision. The default is **off**: a terminal
 * with no vendor feed shows its empty states, which say what is missing,
 * instead of a tape someone has to read the badge on to disbelieve. The cost
 * is stated rather than hidden: a keyless deployment opened for a look is
 * empty unless the operator turns simulation on, or runs demo mode.
 *
 * `DEMO_MODE=1` forces it on. Demo mode is already two independent opt-ins and
 * a loud, non-dismissible banner saying the prints are simulated; an empty
 * demo would demonstrate nothing. The force is reported, so the health page
 * never says "off" while simulated prints are on the tape.
 *
 * Fail closed on a malformed value, the way `resolveBusinessMode` does: a typo
 * such as `SIMULATION_MODE=of` must not land on either branch silently,
 * because then the operator believes a setting took effect that did not.
 */

export type SimulationMode = 'off' | 'on';

export const DEFAULT_SIMULATION_MODE: SimulationMode = 'off';

export class SimulationModeError extends Error {
  constructor(raw: string) {
    super(
      `SIMULATION_MODE="${raw}" is not valid. Expected "off" or "on". ` +
      `Refusing to guess — an unrecognised value is not treated as either.`,
    );
    this.name = 'SimulationModeError';
  }
}

export interface SimulationDecision {
  mode: SimulationMode;
  /** True when `DEMO_MODE=1` turned it on over an unset or `off` setting. */
  forcedByDemo: boolean;
  /** One sentence for /api/health and the Settings page. */
  reason: string;
}

export function resolveSimulationMode(env: NodeJS.ProcessEnv = process.env): SimulationDecision {
  const raw = env.SIMULATION_MODE;
  let configured: SimulationMode = DEFAULT_SIMULATION_MODE;
  if (raw !== undefined && raw.trim() !== '') {
    const v = raw.trim();
    if (v !== 'off' && v !== 'on') throw new SimulationModeError(raw);
    configured = v;
  }
  const demo = env.DEMO_MODE === '1';
  if (configured === 'on') {
    return {
      mode: 'on',
      forcedByDemo: false,
      reason:
        'SIMULATION_MODE=on — simulated option prints and dark-pool prints are produced ' +
        'whenever no live options feed is running. Every one carries source "simulation" ' +
        'and is excluded from the track record.',
    };
  }
  if (demo) {
    return {
      mode: 'on',
      forcedByDemo: true,
      reason:
        'DEMO_MODE=1 forces simulation on (SIMULATION_MODE is ' +
        `${raw === undefined || raw.trim() === '' ? 'unset' : 'off'}). ` +
        'The demo banner says the prints are simulated.',
    };
  }
  return {
    mode: 'off',
    forcedByDemo: false,
    reason:
      `SIMULATION_MODE is ${raw === undefined || raw.trim() === '' ? 'unset (default off)' : 'off'} — ` +
      'no simulated prints are produced. Pages with no live source show their empty states. ' +
      'Set SIMULATION_MODE=on to run the simulator.',
  };
}
