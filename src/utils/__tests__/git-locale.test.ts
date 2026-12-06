import { describe, it, expect } from 'vitest';
import { withEnglishGitMessages } from '../git-locale.js';

describe('withEnglishGitMessages', () => {
  it('sets only the messages to English, and keeps the character set and the rest', () => {
    const env = withEnglishGitMessages({ PATH: '/usr/bin', LANG: 'de_DE.UTF-8', LC_TIME: 'fr_FR.UTF-8', LC_MESSAGES: 'de_DE.UTF-8' }, 'linux');
    expect(env).toEqual({ PATH: '/usr/bin', LANG: 'de_DE.UTF-8', LC_TIME: 'fr_FR.UTF-8', LC_MESSAGES: 'C' });
  });

  it('gives LC_ALL to every other category, as it overrode them and LC_MESSAGES', () => {
    const env = withEnglishGitMessages({ LANG: 'en_US.UTF-8', LC_ALL: 'de_DE.UTF-8', LC_CTYPE: 'ja_JP.UTF-8', LC_TERMINAL: 'iTerm2' }, 'darwin');
    expect(env.LC_ALL).toBeUndefined();
    expect(env.LC_MESSAGES).toBe('C');
    expect(env.LC_CTYPE).toBe('de_DE.UTF-8');
    expect(env.LC_COLLATE).toBe('de_DE.UTF-8');
    expect(env.LC_TIME).toBe('de_DE.UTF-8');
    expect(env.LANG).toBe('en_US.UTF-8');
    // Not a locale category
    expect(env.LC_TERMINAL).toBe('iTerm2');
  });

  it('drops LANGUAGE, which some gettext builds read before LC_MESSAGES', () => {
    const env = withEnglishGitMessages({ LANG: 'de_DE.UTF-8', LANGUAGE: 'de:en' }, 'linux');
    expect('LANGUAGE' in env).toBe(false);
    expect(env.LC_MESSAGES).toBe('C');
  });

  it('leaves an empty LC_ALL out without spreading it', () => {
    const env = withEnglishGitMessages({ LANG: 'de_DE.UTF-8', LC_ALL: '' }, 'linux');
    expect(env).toEqual({ LANG: 'de_DE.UTF-8', LC_MESSAGES: 'C' });
  });

  it('matches the names without regard to case on Windows only', () => {
    const windows = withEnglishGitMessages({ Path: 'C:\\Windows', lc_all: 'de_DE', Language: 'de' }, 'win32');
    expect(windows).toEqual(expect.objectContaining({ Path: 'C:\\Windows', LC_CTYPE: 'de_DE', LC_MESSAGES: 'C' }));
    expect('lc_all' in windows).toBe(false);
    expect('Language' in windows).toBe(false);

    // Elsewhere these are other variables, which locales don't read
    const linux = withEnglishGitMessages({ lc_all: 'de_DE', LANG: 'de_DE.UTF-8' }, 'linux');
    expect(linux).toEqual({ lc_all: 'de_DE', LANG: 'de_DE.UTF-8', LC_MESSAGES: 'C' });
  });

  it('does not change the environment it was given', () => {
    const original = { LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' };
    withEnglishGitMessages(original, 'linux');
    expect(original).toEqual({ LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de' });
  });
});
