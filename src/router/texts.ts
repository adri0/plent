import { BOT_NAME } from '../bot.ts';

// Every fixed message the bot sends without the model. Short, for phones.

export function intro(kind: 'dm' | 'group'): string {
  return kind === 'group'
    ? `Hi! I'm ${BOT_NAME}, a plant care helper. To activate me, send @${BOT_NAME} with the code you got.`
    : `Hi! I'm ${BOT_NAME}, a plant care helper. To activate me, send me the code you got.`;
}

export function activated(
  kind: 'dm' | 'group',
  settings: { timezone: string; reminderTime: string },
): string {
  const how =
    kind === 'group'
      ? "I'll only respond when you mention me or reply to my messages."
      : "I'll respond to your messages here.";
  const ask = kind === 'group' ? `@${BOT_NAME} change reminder time` : 'change reminder time';
  return (
    `Activated. ${how} I store your plants, care history and our chats here so I can remind you. ` +
    `Time zone: ${settings.timezone}, daily reminders at ${clock(settings.reminderTime)}. ` +
    `Say "${ask}" to adjust. What plants do you have?`
  );
}

export function welcomeBack(): string {
  return "I'm back. Your plants and reminders are as you left them.";
}

export const WRONG_CODE = "That code didn't work. Check it and try again.";
export const CODE_ATTEMPTS_USED =
  "That code didn't work, and that was the last try for now. Try again in an hour.";

export const PHOTO_RECEIVED = "I can't look at photos yet, can you describe what you see?";

export const CAP_REACHED =
  "I've done all I can for today in this chat. I'll be back tomorrow, and reminders still go out.";

export function privacy(kind: 'dm' | 'group'): string {
  const mention = kind === 'group' ? `@${BOT_NAME} ` : '';
  return [
    `What I keep: your plants, their care history and notes, display names, and the messages that`,
    `mention me or reply to me, plus my own (message text for 90 days). Other messages in this chat`,
    `are never stored. Phone numbers are never sent to the AI model.`,
    ``,
    `"${mention}delete our data" deletes everything for this chat.`,
    `"${mention}forget me" deletes what I know about you; care you logged stays, without your name.`,
  ].join('\n');
}

export const DELETE_ASK =
  'This deletes all your plants, care history, notes and our messages here, and switches me off ' +
  'until you activate me again with a new code. Reply DELETE to this message to confirm.';

export function deleted(kind: 'dm' | 'group'): string {
  const how = kind === 'group' ? `send @${BOT_NAME} with a new code` : 'send me a new code';
  return `Done, everything is deleted. To use me again, ${how}.`;
}

export const DELETE_EXPIRED = 'That confirmation has expired. Ask me to delete your data again.';

export const FORGOTTEN = "Done, I've forgotten you. Care you logged stays, without your name.";

// '09:00' or '09:00:00' → '9:00'.
export function clock(time: string): string {
  const [hours = '0', minutes = '00'] = time.split(':');
  return `${String(Number(hours))}:${minutes}`;
}

export const ADMIN_NOT_FORGOTTEN =
  "You're the admin, so I can't forget you this way: that would leave me without one.";
