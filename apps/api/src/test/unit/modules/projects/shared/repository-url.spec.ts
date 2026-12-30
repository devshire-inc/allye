import { normalizeRepositoryUrl, stripRepositoryUrlSecrets, withoutUrlCredentials } from '../../../../../modules/projects/shared/repository-url.js';

describe('normalizeRepositoryUrl (ALY-15 D-01)', () => {
  it.each([
    'https://github.com/org/repo',
    'git@github.com:Org/Repo.git',
    'https://user:tok@github.com/org/repo/',
    'ssh://git@github.com:22/org/repo.git',
    'https://github.com/org/repo?x=1#y',
    'http://github.com/org/repo.git/',
    'git://github.com/org/repo.git',
    'git+ssh://git@github.com/org/repo.git',
    'github.com/org/repo',
    'GitHub.com/Org/Repo.git',
    '  https://github.com/org/repo  ',
  ])('normalizes %s to github.com/org/repo (AC-12, D-26)', (input) => {
    expect(normalizeRepositoryUrl(input)).toBe('github.com/org/repo');
  });

  it('keeps every GitLab subgroup segment (AC-12)', () => {
    expect(normalizeRepositoryUrl('git@gitlab.com:Group/Sub/Repo.git')).toBe('gitlab.com/group/sub/repo');
    expect(normalizeRepositoryUrl('https://gitlab.com/group/sub/repo')).toBe('gitlab.com/group/sub/repo');
    expect(normalizeRepositoryUrl('https://gitlab.com/group/repo')).toBe('gitlab.com/group/repo');
  });

  it('strips trailing slash, then .git, then slash in that order', () => {
    expect(normalizeRepositoryUrl('https://github.com/org/repo.git/')).toBe('github.com/org/repo');
    expect(normalizeRepositoryUrl('https://github.com/org/repo/.git')).toBe('github.com/org/repo');
    expect(normalizeRepositoryUrl('https://github.com/org/repo.git.git')).toBe('github.com/org/repo.git');
  });

  it('rewrites the scp form without user', () => {
    expect(normalizeRepositoryUrl('github.com:org/repo.git')).toBe('github.com/org/repo');
  });

  it('never keeps credentials, port, query or fragment (AC-21)', () => {
    const result = normalizeRepositoryUrl('https://alice:s3cr3t@github.com:8443/org/repo.git?token=abc#frag');
    expect(result).toBe('github.com/org/repo');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['inner whitespace', 'https://github.com/org/my repo'],
    ['tab', 'https://github.com/org/\trepo'],
    ['control char', 'https://github.com/org/repo\u0000'],
    ['newline', 'https://github.com/org/repo\nfoo'],
  ])('rejects %s', (_label, input) => {
    expect(normalizeRepositoryUrl(input)).toBeNull();
  });

  it.each([
    'ftp://github.com/org/repo',
    'file:///home/me/repo',
    'javascript:alert(1)',
    'mailto:me@example.com',
    'data:text/plain,hello',
  ])('rejects the non-git scheme %s', (input) => {
    expect(normalizeRepositoryUrl(input)).toBeNull();
  });

  it.each([
    ['no host dot and no scheme', 'org/repo'],
    ['host only', 'https://github.com'],
    ['host only with slash', 'https://github.com/'],
    ['host only scheme-less', 'github.com'],
    ['only .git path', 'https://github.com/.git'],
    ['garbage', 'not a url'],
    ['scheme without host', 'https:///org/repo'],
  ])('returns null for %s', (_label, input) => {
    expect(normalizeRepositoryUrl(input)).toBeNull();
  });

  it('returns null for null or undefined input', () => {
    expect(normalizeRepositoryUrl(undefined)).toBeNull();
    expect(normalizeRepositoryUrl(null)).toBeNull();
  });

  it('returns null when the normalized value exceeds 500 characters', () => {
    expect(normalizeRepositoryUrl(`https://github.com/org/${'a'.repeat(600)}`)).toBeNull();
  });
});

describe('stripRepositoryUrlSecrets (ALY-15)', () => {
  it.each([
    ['https://user:tok@github.com/org/repo?access_token=x#frag', 'https://github.com/org/repo'],
    ['https://github.com/Org/Repo.git', 'https://github.com/Org/Repo.git'],
    ['ssh://git:pw@github.com:22/org/repo.git', 'ssh://github.com:22/org/repo.git'],
    ['git@github.com:org/repo.git', 'ssh://github.com/org/repo.git'],
    ['github.com/org/repo', 'https://github.com/org/repo'],
  ])('%s → %s', (input, expected) => {
    expect(stripRepositoryUrlSecrets(input)).toBe(expected);
  });

  it.each([null, undefined, '', 'not a url', 'ftp://u:p@files.example.com/repo', 'https://github.com/org/my repo'])(
    'returns null for %j',
    (input) => {
      expect(stripRepositoryUrlSecrets(input)).toBeNull();
    },
  );
});

describe('credentials hidden in the path (ALY-15)', () => {
  it.each([
    'bento.f:SECRET@github.com/acme/api',
    'https:\\\\u:SECRET@github.com/a/b',
    'https://github.com/oauth2:SECRET@gitlab.com/a',
    'http://u:SECRET@github.com/a;token=SECRET',
  ])('%s never yields the secret', (input) => {
    expect(normalizeRepositoryUrl(input)).toBeNull();
    expect(stripRepositoryUrlSecrets(input)).toBeNull();
  });

  it.each([
    ['git@github.com:org/repo.git', 'github.com/org/repo'],
    ['ssh://git@github.com/org/repo.git', 'github.com/org/repo'],
    ['git+ssh://git@github.com/org/repo.git', 'github.com/org/repo'],
    ['https://u%40corp:p%3Ass@github.com/org/repo', 'github.com/org/repo'],
    ['https://[::1]:8443/org/repo.git', '[::1]/org/repo'],
    ['gitlab.com/group/sub/repo', 'gitlab.com/group/sub/repo'],
  ])('keeps the valid form %s', (input, expected) => {
    expect(normalizeRepositoryUrl(input)).toBe(expected);
    expect(stripRepositoryUrlSecrets(input)).not.toBeNull();
  });
});

describe('withoutUrlCredentials', () => {
  it.each([
    ['https://user:tok@github.com/org/repo', 'https://github.com/org/repo'],
    ['https://tok@github.com/org/repo', 'https://github.com/org/repo'],
    ['https://github.com/org/repo?access_token=x', 'https://github.com/org/repo'],
    ['ssh://git:pw@github.com/org/repo.git', 'ssh://github.com/org/repo.git'],
    ['ssh://org-1:pw@github.com/a/b.git', 'ssh://github.com/a/b.git'],
    ['ssh://org-1@github.com/a/b.git?token=x#y', 'ssh://org-1@github.com/a/b.git'],
    ['org-1@github.com:a/b.git?token=x', 'ssh://org-1@github.com/a/b.git'],
    ['org-1@github.com/a/b', 'https://github.com/a/b'],
    ['git@github.com/a/b', 'https://github.com/a/b'],
    ['git://tok@github.com/a/b', 'git://github.com/a/b'],
    ['ssh://ghp_abcdefghij@github.com/a/b.git', 'ssh://github.com/a/b.git'],
    ['glpat-abcdefghij@gitlab.com:a/b.git', 'ssh://gitlab.com/a/b.git'],
    [`${'a1'.repeat(20)}@github.com:a/b.git`, 'ssh://github.com/a/b.git'],
    ['ssh://a%3Ab@github.com/a/b.git', 'ssh://github.com/a/b.git'],
    ['org-1:pw@github.com:a/b.git', null],
    ['ftp://u:p@files.example.com/repo', null],
  ])('%s is stored and shown as %s', (input, expected) => {
    expect(withoutUrlCredentials(input)).toBe(expected);
  });

  it.each(['https://github.com/Org/Repo.git', 'github.com/org/repo', 'git@github.com:org/repo.git', 'ssh://git@github.com:22/org/repo.git', 'org-1@github.com:a/b.git', 'ssh://org-1@github.com/a/b.git', 'git+ssh://org-1@github.com/a/b.git', 'APKAEXAMPLE@git-codecommit.example.com:v1/repos/x', 'ftp://files.example.com/repo'])(
    '%s has no credential and stays as it is',
    (input) => expect(withoutUrlCredentials(input)).toBe(input),
  );

  it.each([null, undefined, ''])('%j is null', (input) => expect(withoutUrlCredentials(input)).toBeNull());
});
