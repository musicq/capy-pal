/**
 * The action gate's rules (DESIGN.md §5): deterministic code, no model judgment. What can be undone runs on its own;
 * what can't, or speaks for the user, waits for them; in a turn that read outside content, nothing outward runs.
 */
import type { Risk } from './tools.ts';

export interface GateSettings {
  /** the user let the agent send in their name without asking (still asks in a tainted or background turn) */
  autoSend?: boolean;
}

export interface GateTurn {
  /** the turn has read something the user didn't write (a mail, a web page) */
  tainted: boolean;
  /** nobody wrote in this turn */
  background: boolean;
}

export type GateDecision = 'allow' | 'confirm';

export function decide(risk: Risk, turn: GateTurn, settings: GateSettings = {}): GateDecision {
  switch (risk) {
    case 'read':
    case 'reversible_write':
      return 'allow';
    case 'send_as_user':
      return settings.autoSend && !turn.tainted && !turn.background ? 'allow' : 'confirm';
    case 'grant':
      return !turn.tainted && !turn.background ? 'allow' : 'confirm';
    case 'external':
    case 'delete':
      return 'confirm';
  }
}
