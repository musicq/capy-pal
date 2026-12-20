import { fail, ok, str, type Tool } from '../agent/tools.ts';
import { post, segment, type GoogleApi } from './google.ts';
import { outside, pageToken, spec, stringField, validDate } from './tool-spec.ts';

export function contactTools(api: GoogleApi): Tool[] {
  return [
    {
      spec: spec(
        'contacts_search',
        'Look up Google Contacts by name, nickname or the start of an email address; returns matching names and emails. When several people could fit, ask the user which one.',
        { query: stringField('Name, nickname or start of an email address') },
        ['query'],
      ),
      async run(_ctx, args) {
        const query = str(args.query);
        if (!query) return fail('A name or the start of an email address is needed.');
        const path = '/people:searchContacts?';
        const q = new URLSearchParams({ query: '', readMask: 'names,emailAddresses', pageSize: '20' });
        await api.json(path + q);
        q.set('query', query);
        const res = await api.json<{
          results?: { person: { names?: { displayName: string }[]; emailAddresses?: { value: string }[] } }[];
        }>(path + q);
        return outside(
          (res.results ?? []).map(({ person }) => ({
            names: person.names?.map(n => n.displayName),
            emails: person.emailAddresses?.map(e => e.value),
          })),
        );
      },
    },
  ];
}
const listId = stringField('List ID. Leave it out for the default list.');
const taskPath = (list: unknown) => '/lists/' + segment(str(list) ?? '@default') + '/tasks';

export function taskTools(api: GoogleApi): Tool[] {
  return [
    {
      spec: spec('tasks_lists', 'List the task lists in Google Tasks and their IDs.', { pageToken }, []),
      async run(_ctx, args) {
        const q = new URLSearchParams({ maxResults: '50', fields: 'nextPageToken,items(id,title)' });
        if (str(args.pageToken)) q.set('pageToken', str(args.pageToken)!);
        return outside(await api.json('/users/@me/lists?' + q));
      },
    },
    {
      spec: spec(
        'tasks_list',
        'Read the tasks in a list live from Google. Only unfinished ones by default.',
        { list: listId, completed: { type: 'boolean', description: 'Also show completed tasks' }, pageToken },
        [],
      ),
      async run(_ctx, args) {
        const completed = String(args.completed === true);
        const q = new URLSearchParams({
          maxResults: '50',
          showCompleted: completed,
          showHidden: completed,
          fields: 'nextPageToken,items(id,title,notes,status,due,parent)',
        });
        if (str(args.pageToken)) q.set('pageToken', str(args.pageToken)!);
        return outside(await api.json(taskPath(args.list) + '?' + q));
      },
    },
    {
      spec: spec(
        'tasks_create',
        'Create a task in one of the user’s Google Tasks lists. The date is only to the day; for a reminder at a set time use reminder_set.',
        {
          list: listId,
          title: stringField('Title'),
          notes: stringField('Notes'),
          date: stringField('Due date YYYY-MM-DD'),
        },
        ['title'],
        'reversible_write',
      ),
      async run(_ctx, args) {
        const title = str(args.title),
          date = str(args.date);
        if (!title || (args.date !== undefined && (!date || !validDate(date))))
          return fail('A title is needed, and the date must be a valid YYYY-MM-DD.');
        const t = await api.json<{ id: string }>(
          taskPath(args.list) + '?fields=id',
          post({ title, notes: str(args.notes), due: date && date + 'T00:00:00Z' }),
        );
        return ok(`Task created (${t.id}).`);
      },
    },
    {
      spec: spec(
        'tasks_set_status',
        'Mark one of the user’s own Google tasks completed, or reopen it.',
        { list: listId, id: stringField('Task ID'), completed: { type: 'boolean' } },
        ['id', 'completed'],
        'reversible_write',
      ),
      async run(_ctx, args) {
        if (typeof args.completed !== 'boolean') return fail('Say whether to complete or reopen it.');
        const path = taskPath(args.list) + '/' + segment(str(args.id) ?? '');
        await api.json(path + '?fields=id', {
          ...post({ status: args.completed ? 'completed' : 'needsAction' }),
          method: 'PATCH',
        });
        return ok(args.completed ? 'Marked completed.' : 'Reopened.');
      },
    },
  ];
}
