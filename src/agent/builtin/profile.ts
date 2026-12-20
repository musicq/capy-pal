/**
 * The few facts the core itself needs about the user. A chat app tells us a display name and sometimes a language,
 * never a time zone, and there is nowhere to fill in a form: the agent asks once, in the conversation, and records it.
 */
import { isTimezone } from '../../lib/time.ts';
import type { Store, User } from '../../store/index.ts';
import { fail, ok, str, type Tool } from '../tools.ts';

export function profileTools(store: Store): Tool[] {
  return [
    {
      spec: {
        name: 'profile_set',
        description:
          'Note what to call the user, their timezone, and whether they let you pick times on your own to reach out to them. The timezone is an IANA name; when the user gives a city, work it out yourself. Change things only when the user says so; never guess.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'What to call the user' },
            timezone: { type: 'string', description: 'IANA timezone name' },
            explore: {
              type: 'boolean',
              description:
                "Your own time, on or off. When they say they don't want to be disturbed unasked, or tell you not to reach out on your own, turn it off; when they say it's fine again, turn it on. Fill in only when they bring it up.",
            },
          },
        },
        risk: 'reversible_write',
      },
      async run(ctx, args) {
        const name = str(args.name);
        const timezone = str(args.timezone);
        const explore = typeof args.explore === 'boolean' ? args.explore : undefined;
        if (!name && !timezone && explore === undefined) return fail('Nothing to note down.');
        if (timezone && !isTimezone(timezone))
          return fail(`Unknown timezone: ${timezone}. Use an IANA name, e.g. Asia/Shanghai.`);
        await store.updateUser(ctx.userId, {
          ...(name && { name }),
          ...(timezone && { timezone }),
          ...(explore !== undefined && { explore }),
        });
        return ok('Noted.');
      },
    },
  ];
}

export function profileSection(user: User): string {
  return [
    `Name: ${user.name ?? 'not known yet'}`,
    `Timezone: ${user.timezone ?? 'not known yet (before doing anything by their time, ask which city they are in and save it with profile_set)'}`,
    `Your own time: ${user.explore ? 'on' : "turned off by them: don't set yourself any times, and don't reach out on your own"}`,
  ].join('\n');
}
