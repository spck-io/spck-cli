/**
 * The environment for Git, with its messages in English.
 *
 * The CLI reads Git's messages to tell what happened (a conflict, a rejected
 * push, a sign-in prompt), and those words are translated under the user's
 * locale. Only the messages' category changes: LC_ALL=C would also set
 * LC_CTYPE to ASCII for Git and for the hooks it runs, and Python or Perl
 * hooks then misread UTF-8 file names and text. LC_ALL overrides LC_MESSAGES,
 * so its value moves to each of the other categories; LANGUAGE goes too, as
 * some gettext builds read it whatever LC_MESSAGES says. Git for Windows reads
 * the same variables (its gettext falls back to the Windows UI language only
 * when none is set).
 */

// Every category LC_ALL stands for, apart from LC_MESSAGES
const CATEGORIES = [
  'LC_CTYPE', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY',
  'LC_PAPER', 'LC_NAME', 'LC_ADDRESS', 'LC_TELEPHONE', 'LC_MEASUREMENT', 'LC_IDENTIFICATION',
];

export function withEnglishGitMessages(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  // Windows names variables without regard to case
  const nameOf = (key: string) => (platform === 'win32' ? key.toUpperCase() : key);
  let all: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (nameOf(key) === 'LC_ALL' && value) all = value;
  }

  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const name = nameOf(key);
    if (name === 'LC_ALL' || name === 'LC_MESSAGES' || name === 'LANGUAGE') continue;
    // LC_ALL overrode these, and takes their place below
    if (all !== undefined && CATEGORIES.includes(name)) continue;
    result[key] = value;
  }
  if (all !== undefined) {
    for (const category of CATEGORIES) result[category] = all;
  }
  result.LC_MESSAGES = 'C';
  return result;
}
