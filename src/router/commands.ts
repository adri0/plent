// Messages the router answers itself, without the model: the privacy commands any member can
// send, and the admin commands, only in the admin's DM. Matching is strict (the whole message,
// apart from case, spaces and end punctuation), so ordinary sentences go to the agent.

export type UserCommand = 'privacy' | 'delete_data' | 'forget_me';

const USER_COMMANDS: Record<string, UserCommand> = {
  privacy: 'privacy',
  'delete our data': 'delete_data',
  'delete my data': 'delete_data',
  'forget me': 'forget_me',
};

export function parseUserCommand(text: string): UserCommand | undefined {
  const normalized = text
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return USER_COMMANDS[normalized];
}

// The confirmation for "delete our data": DELETE in capitals, alone.
export function isDeleteConfirmation(text: string): boolean {
  return text.trim().replace(/[.!]+$/, '') === 'DELETE';
}

export type AdminCommand =
  | { name: 'code' }
  | { name: 'households' }
  | { name: 'deactivate'; householdId: string }
  | { name: 'usage' }
  | { name: 'health' }
  | { name: 'help' }
  | { name: 'unknown'; given: string };

export function isAdminCommandText(text: string): boolean {
  return text.trimStart().startsWith('/');
}

export function parseAdminCommand(text: string): AdminCommand {
  const [head = '', ...rest] = text.trim().split(/\s+/);
  const name = head.slice(1).toLowerCase();
  switch (name) {
    case 'code':
    case 'households':
    case 'usage':
    case 'health':
    case 'help':
      return { name };
    case 'deactivate': {
      const householdId = rest[0];
      return householdId === undefined ? { name: 'unknown', given: head } : { name, householdId };
    }
    default:
      return { name: 'unknown', given: head };
  }
}
