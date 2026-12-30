import type { QuickAddNoteReason, QuickAddPriority } from '../parse';

export interface ParseCase {
  name: string;
  /** Grammar rule the row belongs to (every rule needs at least two rows). */
  rule:
    | 'priority'
    | 'tag'
    | 'spec'
    | 'punctuation'
    | 'empty-title'
    | 'dismissed'
    | 'literal'
    | 'limits'
    | 'date-relative'
    | 'date-weekday'
    | 'date-next'
    | 'date-in'
    | 'date-month'
    | 'date-iso'
    | 'date-someday'
    | 'date-invalid'
    | 'date-ambiguous'
    | 'date-order';
  input: string;
  dismissed?: string[];
  title: string;
  priority?: QuickAddPriority;
  tags?: string[];
  specKey?: string;
  /** Expected ISO date (today is 2026-10-18, a Sunday). */
  scheduledFor?: string;
  /** True when a `someday` token is consumed. */
  someday?: boolean;
  /** Raw text of the consumed tokens, in order. */
  tokenRaws?: string[];
  noteReasons?: QuickAddNoteReason[];
}

const TAG_30 = 'x'.repeat(30);
const TAG_31 = 'x'.repeat(31);
const TEN_TAGS = Array.from({ length: 10 }, (_, i) => `#t${i}`);

export const PARSE_CASES: ParseCase[] = [
  // priority (AC-03)
  { name: 'priority high', rule: 'priority', input: 'fix bug !high', title: 'fix bug', priority: 'high', tokenRaws: ['!high'] },
  { name: 'priority urgent any case', rule: 'priority', input: 'fix !URGENT bug', title: 'fix bug', priority: 'urgent', tokenRaws: ['!URGENT'] },
  { name: 'priority medium', rule: 'priority', input: 'fix !Medium bug', title: 'fix bug', priority: 'medium', tokenRaws: ['!Medium'] },
  { name: 'priority low', rule: 'priority', input: 'fix !low', title: 'fix', priority: 'low', tokenRaws: ['!low'] },
  { name: 'priority !1 is urgent', rule: 'priority', input: 'a !1', title: 'a', priority: 'urgent', tokenRaws: ['!1'] },
  { name: 'priority !2 is high', rule: 'priority', input: 'a !2', title: 'a', priority: 'high', tokenRaws: ['!2'] },
  { name: 'priority !3 is medium', rule: 'priority', input: 'a !3', title: 'a', priority: 'medium', tokenRaws: ['!3'] },
  { name: 'priority !4 is low', rule: 'priority', input: 'a !4', title: 'a', priority: 'low', tokenRaws: ['!4'] },
  { name: 'only the first priority is consumed', rule: 'priority', input: 'a !high !low', title: 'a !low', priority: 'high', tokenRaws: ['!high'] },
  { name: 'priority in the middle', rule: 'priority', input: '!low a b', title: 'a b', priority: 'low', tokenRaws: ['!low'] },
  { name: '!0 stays in the title', rule: 'priority', input: 'a !0', title: 'a !0', tokenRaws: [] },
  { name: '!5 stays in the title', rule: 'priority', input: 'a !5', title: 'a !5', tokenRaws: [] },
  { name: '!10 stays in the title', rule: 'priority', input: 'a !10', title: 'a !10', tokenRaws: [] },
  { name: '! alone stays in the title', rule: 'priority', input: 'a ! b', title: 'a ! b', tokenRaws: [] },
  { name: 'unknown priority word stays', rule: 'priority', input: 'a !highest', title: 'a !highest', tokenRaws: [] },
  { name: 'priority named like an object property stays', rule: 'priority', input: 'a !constructor !toString', title: 'a !constructor !toString', tokenRaws: [] },

  // tags (AC-05, D-03)
  { name: 'single tag', rule: 'tag', input: 'a #mcp', title: 'a', tags: ['mcp'], tokenRaws: ['#mcp'] },
  { name: 'several tags keep order', rule: 'tag', input: '#b a #c', title: 'a', tags: ['b', 'c'], tokenRaws: ['#b', '#c'] },
  { name: 'unicode tags, digits, underscore and hyphen', rule: 'tag', input: 'buy #café #日本語 #1 #a_b #a-b', title: 'buy', tags: ['café', '日本語', '1', 'a_b', 'a-b'], tokenRaws: ['#café', '#日本語', '#1', '#a_b', '#a-b'] },
  { name: 'c# is not a tag', rule: 'tag', input: 'learn c# today', title: 'learn c#', scheduledFor: '2026-10-18', tokenRaws: ['today'] },
  { name: '##x is not a tag', rule: 'tag', input: 'a ##x', title: 'a ##x', tokenRaws: [] },
  { name: '# alone is not a tag', rule: 'tag', input: 'a # b', title: 'a # b', tokenRaws: [] },
  { name: 'tag with an inner dot stays', rule: 'tag', input: 'a #x.y', title: 'a #x.y', tokenRaws: [] },
  { name: 'duplicate tags dedupe case-insensitively', rule: 'tag', input: 'a #Mcp #mcp', title: 'a', tags: ['Mcp'], tokenRaws: ['#Mcp', '#mcp'] },

  // spec key (AC-04, D-04)
  { name: 'spec key', rule: 'spec', input: 'do @ALY-57', title: 'do', specKey: 'ALY-57', tokenRaws: ['@ALY-57'] },
  { name: 'spec key is upper-cased', rule: 'spec', input: 'do @aly-7 now', title: 'do now', specKey: 'ALY-7', tokenRaws: ['@aly-7'] },
  { name: 'spec key with digits in the prefix and six digits', rule: 'spec', input: 'x @A1B2-123456', title: 'x', specKey: 'A1B2-123456', tokenRaws: ['@A1B2-123456'] },
  { name: 'dotted task key stays', rule: 'spec', input: 'do @ALY-57.2', title: 'do @ALY-57.2', tokenRaws: [] },
  { name: '@x stays', rule: 'spec', input: 'do @x', title: 'do @x', tokenRaws: [] },
  { name: 'e-mail stays', rule: 'spec', input: 'mail a@b.com', title: 'mail a@b.com', tokenRaws: [] },
  { name: 'one letter prefix stays', rule: 'spec', input: 'do @A-1', title: 'do @A-1', tokenRaws: [] },
  { name: 'eleven character prefix stays', rule: 'spec', input: 'do @ABCDEFGHIJK-1', title: 'do @ABCDEFGHIJK-1', tokenRaws: [] },
  { name: 'seven digits stay', rule: 'spec', input: 'do @ALY-1234567', title: 'do @ALY-1234567', tokenRaws: [] },
  { name: 'only the first spec key is consumed', rule: 'spec', input: 'do @ALY-1 @ALY-2', title: 'do @ALY-2', specKey: 'ALY-1', tokenRaws: ['@ALY-1'] },

  // punctuation (AC-05)
  { name: 'comma after a tag stays in the title', rule: 'punctuation', input: 'a #mcp, b', title: 'a, b', tags: ['mcp'], tokenRaws: ['#mcp'] },
  { name: 'period after a priority', rule: 'punctuation', input: 'a !high.', title: 'a.', priority: 'high', tokenRaws: ['!high'] },
  { name: 'period after a spec key', rule: 'punctuation', input: 'do @ALY-57.', title: 'do.', specKey: 'ALY-57', tokenRaws: ['@ALY-57'] },
  { name: 'question mark after a tag', rule: 'punctuation', input: 'ship #mcp? yes', title: 'ship? yes', tags: ['mcp'], tokenRaws: ['#mcp'] },
  { name: 'punctuation after every token kind', rule: 'punctuation', input: 'x #a, !low; @ALY-1.', title: 'x,;.', priority: 'low', tags: ['a'], specKey: 'ALY-1', tokenRaws: ['#a', '!low', '@ALY-1'] },
  { name: 'whitespace is collapsed', rule: 'punctuation', input: '  a   #x \t b  ', title: 'a b', tags: ['x'], tokenRaws: ['#x'] },

  // empty title rule (BR-03)
  { name: 'only a priority', rule: 'empty-title', input: '!high', title: '!high', tokenRaws: [] },
  { name: 'only tags', rule: 'empty-title', input: '#a #b #c', title: '#a #b #c', tokenRaws: [] },
  { name: 'only a spec key and a priority', rule: 'empty-title', input: '@ALY-1 !low', title: '@ALY-1 !low', tokenRaws: [] },
  { name: 'only a token with punctuation', rule: 'empty-title', input: '!high.', title: '!high.', tokenRaws: [] },
  { name: 'padded fallback returns the raw input', rule: 'empty-title', input: '  !high  ', title: '  !high  ', tokenRaws: [] },
  { name: 'a dash alone does not count as a title', rule: 'empty-title', input: '- !high', title: '- !high', tokenRaws: [] },
  { name: 'ellipsis does not count as a title', rule: 'empty-title', input: '!high ...', title: '!high ...', tokenRaws: [] },
  { name: 'a digit is a title', rule: 'empty-title', input: '5 !high', title: '5', priority: 'high', tokenRaws: ['!high'] },
  { name: 'empty input', rule: 'empty-title', input: '', title: '', tokenRaws: [] },
  { name: 'blank input', rule: 'empty-title', input: '   ', title: '', tokenRaws: [] },

  // dismissed tokens (AC-02, D-07)
  { name: 'dismissed priority stays in the title', rule: 'dismissed', input: 'a !high', dismissed: ['priority:!high:1'], title: 'a !high', tokenRaws: [] },
  { name: 'dismissed first tag, second kept', rule: 'dismissed', input: 'a #x #y', dismissed: ['tag:#x:1'], title: 'a #x', tags: ['y'], tokenRaws: ['#y'] },
  { name: 'dismissing the first priority lets the next one win', rule: 'dismissed', input: 'a !high !low', dismissed: ['priority:!high:1'], title: 'a !high', priority: 'low', tokenRaws: ['!low'] },
  { name: 'dismissal keys count the nth occurrence', rule: 'dismissed', input: 'a #x #x b', dismissed: ['tag:#x:2'], title: 'a #x b', tags: ['x'], tokenRaws: ['#x'] },
  { name: 'dismissed key is case-insensitive on the raw word', rule: 'dismissed', input: 'a !HIGH', dismissed: ['priority:!high:1'], title: 'a !HIGH', tokenRaws: [] },
  { name: 'dismissed spec key', rule: 'dismissed', input: 'a @ALY-1', dismissed: ['spec:@aly-1:1'], title: 'a @ALY-1', tokenRaws: [] },

  // literal text (AC-05, AC-07)
  { name: 'non-English words are plain text', rule: 'literal', input: 'comprar leite amanhã', title: 'comprar leite amanhã', tokenRaws: [] },
  { name: 'markup is inert', rule: 'literal', input: '<img onerror=1> #<b> a', title: '<img onerror=1> #<b> a', tokenRaws: [] },
  { name: 'javascript: strings are inert', rule: 'literal', input: 'javascript:alert(1) #javascript:x', title: 'javascript:alert(1) #javascript:x', tokenRaws: [] },
  { name: 'markup next to real tokens', rule: 'literal', input: '<script>x</script> #ok', title: '<script>x</script>', tags: ['ok'], tokenRaws: ['#ok'] },

  // limits (AC-05, D-07)
  { name: 'a 30 character tag is accepted', rule: 'limits', input: `a #${TAG_30}`, title: 'a', tags: [TAG_30], tokenRaws: [`#${TAG_30}`] },
  { name: 'a 31 character tag stays literal and is noted', rule: 'limits', input: `a #${TAG_31}`, title: `a #${TAG_31}`, tokenRaws: [], noteReasons: ['tag-too-long'] },
  { name: 'the 11th tag stays literal and is noted', rule: 'limits', input: `a ${TEN_TAGS.join(' ')} #extra`, title: 'a #extra', tags: TEN_TAGS.map((t) => t.slice(1)), tokenRaws: TEN_TAGS, noteReasons: ['too-many-tags'] },
  { name: 'a duplicate of a kept tag is not an 11th tag', rule: 'limits', input: `a ${TEN_TAGS.join(' ')} #T0`, title: 'a', tags: TEN_TAGS.map((t) => t.slice(1)), tokenRaws: [...TEN_TAGS, '#T0'] },

  // dates (AC-01, AC-02, D-02)
  { name: 'the AC-01 headline row', rule: 'date-relative', input: 'review PRs tomorrow !high #mcp @ALY-57', title: 'review PRs', priority: 'high', tags: ['mcp'], specKey: 'ALY-57', scheduledFor: '2026-10-19', tokenRaws: ['tomorrow', '!high', '#mcp', '@ALY-57'] },
  { name: 'today', rule: 'date-relative', input: 'x today', title: 'x', scheduledFor: '2026-10-18', tokenRaws: ['today'] },
  { name: 'tomorrow', rule: 'date-relative', input: 'x tomorrow', title: 'x', scheduledFor: '2026-10-19', tokenRaws: ['tomorrow'] },
  { name: 'capitalised Tomorrow mid-sentence', rule: 'date-relative', input: 'call Tomorrow about it', title: 'call about it', scheduledFor: '2026-10-19', tokenRaws: ['Tomorrow'] },
  { name: 'trailing comma stays in the title', rule: 'date-relative', input: 'x tomorrow, ok', title: 'x, ok', scheduledFor: '2026-10-19', tokenRaws: ['tomorrow'] },
  { name: "tomorrow's stays plain text", rule: 'date-relative', input: "review tomorrow's plan", title: "review tomorrow's plan", tokenRaws: [] },
  { name: 'tomorrow-ish stays plain text', rule: 'date-relative', input: 'do it tomorrow-ish', title: 'do it tomorrow-ish', tokenRaws: [] },
  { name: 'mon is the next Monday', rule: 'date-weekday', input: 'call mom mon', title: 'call mom', scheduledFor: '2026-10-19', tokenRaws: ['mon'] },
  { name: 'sunday is a week away, never today', rule: 'date-weekday', input: 'x sunday', title: 'x', scheduledFor: '2026-10-25', tokenRaws: ['sunday'] },
  { name: '3-letter fri', rule: 'date-weekday', input: 'x fri', title: 'x', scheduledFor: '2026-10-23', tokenRaws: ['fri'] },
  { name: 'call mom on sat parses sat', rule: 'date-weekday', input: 'call mom on sat', title: 'call mom on', scheduledFor: '2026-10-24', tokenRaws: ['sat'] },
  { name: 'Wednesday capitalised', rule: 'date-weekday', input: 'x Wednesday', title: 'x', scheduledFor: '2026-10-21', tokenRaws: ['Wednesday'] },
  { name: 'THU upper case', rule: 'date-weekday', input: 'x THU', title: 'x', scheduledFor: '2026-10-22', tokenRaws: ['THU'] },
  { name: 'tue', rule: 'date-weekday', input: 'x tue', title: 'x', scheduledFor: '2026-10-20', tokenRaws: ['tue'] },
  { name: 'next week is the next Monday', rule: 'date-next', input: 'x next week', title: 'x', scheduledFor: '2026-10-19', tokenRaws: ['next week'] },
  { name: 'next fri', rule: 'date-next', input: 'x next fri', title: 'x', scheduledFor: '2026-10-23', tokenRaws: ['next fri'] },
  { name: 'next monday', rule: 'date-next', input: 'x next monday', title: 'x', scheduledFor: '2026-10-19', tokenRaws: ['next monday'] },
  { name: 'next sun', rule: 'date-next', input: 'x next sun', title: 'x', scheduledFor: '2026-10-25', tokenRaws: ['next sun'] },
  { name: 'next sat', rule: 'date-next', input: 'x next sat', title: 'x', scheduledFor: '2026-10-24', tokenRaws: ['next sat'] },
  { name: 'next alone stays', rule: 'date-next', input: 'x next', title: 'x next', tokenRaws: [] },
  { name: 'next month stays', rule: 'date-next', input: 'x next month', title: 'x next month', tokenRaws: [] },
  { name: 'punctuation after next week', rule: 'date-next', input: 'x next week.', title: 'x.', scheduledFor: '2026-10-19', tokenRaws: ['next week'] },
  { name: 'in 3 days', rule: 'date-in', input: 'x in 3 days', title: 'x', scheduledFor: '2026-10-21', tokenRaws: ['in 3 days'] },
  { name: 'in 1 day', rule: 'date-in', input: 'x in 1 day', title: 'x', scheduledFor: '2026-10-19', tokenRaws: ['in 1 day'] },
  { name: 'in 1 week', rule: 'date-in', input: 'x in 1 week', title: 'x', scheduledFor: '2026-10-25', tokenRaws: ['in 1 week'] },
  { name: 'in 2 weeks', rule: 'date-in', input: 'x in 2 weeks', title: 'x', scheduledFor: '2026-11-01', tokenRaws: ['in 2 weeks'] },
  { name: 'in 365 days', rule: 'date-in', input: 'x in 365 days', title: 'x', scheduledFor: '2027-10-18', tokenRaws: ['in 365 days'] },
  { name: 'in 52 weeks', rule: 'date-in', input: 'x in 52 weeks', title: 'x', scheduledFor: '2027-10-17', tokenRaws: ['in 52 weeks'] },
  { name: 'In 2 Days capitalised', rule: 'date-in', input: 'x In 2 Days', title: 'x', scheduledFor: '2026-10-20', tokenRaws: ['In 2 Days'] },
  { name: 'in 3 days with a comma', rule: 'date-in', input: 'x in 3 days, ok', title: 'x, ok', scheduledFor: '2026-10-21', tokenRaws: ['in 3 days'] },
  { name: 'in a day stays', rule: 'date-in', input: 'x in a day', title: 'x in a day', tokenRaws: [] },
  { name: '15 nov', rule: 'date-month', input: 'x 15 nov', title: 'x', scheduledFor: '2026-11-15', tokenRaws: ['15 nov'] },
  { name: 'nov 15', rule: 'date-month', input: 'x nov 15', title: 'x', scheduledFor: '2026-11-15', tokenRaws: ['nov 15'] },
  { name: 'sept 9 rolls to next year', rule: 'date-month', input: 'x sept 9', title: 'x', scheduledFor: '2027-09-09', tokenRaws: ['sept 9'] },
  { name: 'march 3rd rolls to next year', rule: 'date-month', input: 'x march 3rd', title: 'x', scheduledFor: '2027-03-03', tokenRaws: ['march 3rd'] },
  { name: '5th oct rolls to next year', rule: 'date-month', input: 'x 5th oct', title: 'x', scheduledFor: '2027-10-05', tokenRaws: ['5th oct'] },
  { name: '18 oct equal to today stays this year', rule: 'date-month', input: 'x 18 oct', title: 'x', scheduledFor: '2026-10-18', tokenRaws: ['18 oct'] },
  { name: '31 dec', rule: 'date-month', input: 'x 31 dec', title: 'x', scheduledFor: '2026-12-31', tokenRaws: ['31 dec'] },
  { name: '2 jan rolls over the year', rule: 'date-month', input: 'x 2 jan', title: 'x', scheduledFor: '2027-01-02', tokenRaws: ['2 jan'] },
  { name: '17 oct is one day passed', rule: 'date-month', input: 'x 17 oct', title: 'x', scheduledFor: '2027-10-17', tokenRaws: ['17 oct'] },
  { name: '1st Dec with a full capital', rule: 'date-month', input: 'x 1st Dec', title: 'x', scheduledFor: '2026-12-01', tokenRaws: ['1st Dec'] },
  { name: 'December 22nd', rule: 'date-month', input: 'x December 22nd', title: 'x', scheduledFor: '2026-12-22', tokenRaws: ['December 22nd'] },
  { name: 'period after the date', rule: 'date-month', input: 'x 15 nov.', title: 'x.', scheduledFor: '2026-11-15', tokenRaws: ['15 nov'] },
  { name: 'ISO date', rule: 'date-iso', input: 'x 2026-12-01', title: 'x', scheduledFor: '2026-12-01', tokenRaws: ['2026-12-01'] },
  { name: 'a past ISO date is accepted', rule: 'date-iso', input: 'x 2020-01-01', title: 'x', scheduledFor: '2020-01-01', tokenRaws: ['2020-01-01'] },
  { name: 'ISO date with a comma', rule: 'date-iso', input: 'x 2026-12-01, ok', title: 'x, ok', scheduledFor: '2026-12-01', tokenRaws: ['2026-12-01'] },
  { name: 'ISO with one digit month stays', rule: 'date-iso', input: 'x 2026-1-5', title: 'x 2026-1-5', tokenRaws: [] },
  { name: 'x someday', rule: 'date-someday', input: 'x someday', title: 'x', someday: true, tokenRaws: ['someday'] },
  { name: 'someday first', rule: 'date-someday', input: 'someday read a book', title: 'read a book', someday: true, tokenRaws: ['someday'] },
  { name: 'Someday. capitalised with a period', rule: 'date-someday', input: 'x Someday.', title: 'x.', someday: true, tokenRaws: ['Someday'] },
  { name: 'someday with a priority', rule: 'date-someday', input: 'x someday !low', title: 'x', priority: 'low', someday: true, tokenRaws: ['someday', '!low'] },
  { name: 'in 0 days stays literal', rule: 'date-invalid', input: 'x in 0 days', title: 'x in 0 days', tokenRaws: [], noteReasons: ['out-of-range-date'] },
  { name: 'in 400 days stays literal', rule: 'date-invalid', input: 'x in 400 days', title: 'x in 400 days', tokenRaws: [], noteReasons: ['out-of-range-date'] },
  { name: 'in 53 weeks stays literal', rule: 'date-invalid', input: 'x in 53 weeks', title: 'x in 53 weeks', tokenRaws: [], noteReasons: ['out-of-range-date'] },
  { name: '32 nov', rule: 'date-invalid', input: 'x 32 nov', title: 'x 32 nov', tokenRaws: [], noteReasons: ['invalid-date'] },
  { name: 'feb 30', rule: 'date-invalid', input: 'x feb 30', title: 'x feb 30', tokenRaws: [], noteReasons: ['invalid-date'] },
  { name: '29 feb in a non-leap year', rule: 'date-invalid', input: 'x 29 feb', title: 'x 29 feb', tokenRaws: [], noteReasons: ['invalid-date'] },
  { name: '31 apr', rule: 'date-invalid', input: 'x 31 apr', title: 'x 31 apr', tokenRaws: [], noteReasons: ['invalid-date'] },
  { name: 'ISO 2026-02-30', rule: 'date-invalid', input: 'x 2026-02-30', title: 'x 2026-02-30', tokenRaws: [], noteReasons: ['invalid-date'] },
  { name: 'an invalid date then a valid one', rule: 'date-invalid', input: 'x 32 nov tomorrow', title: 'x 32 nov', scheduledFor: '2026-10-19', tokenRaws: ['tomorrow'], noteReasons: ['invalid-date'] },
  { name: 'buy sun cream parses sun', rule: 'date-ambiguous', input: 'buy sun cream', title: 'buy cream', scheduledFor: '2026-10-25', tokenRaws: ['sun'] },
  { name: 'buy sun cream with the chip dismissed', rule: 'date-ambiguous', input: 'buy sun cream', dismissed: ['date:sun:1'], title: 'buy sun cream', tokenRaws: [] },
  { name: 'mar alone is a word', rule: 'date-ambiguous', input: 'x mar', title: 'x mar', tokenRaws: [] },
  { name: 'may alone is a word', rule: 'date-ambiguous', input: 'we may go', title: 'we may go', tokenRaws: [] },
  { name: 'sep alone is a word', rule: 'date-ambiguous', input: 'x sep', title: 'x sep', tokenRaws: [] },
  { name: 'may 5 is a date', rule: 'date-ambiguous', input: 'x may 5', title: 'x', scheduledFor: '2027-05-05', tokenRaws: ['may 5'] },
  { name: '5 may is a date', rule: 'date-ambiguous', input: 'x 5 may', title: 'x', scheduledFor: '2027-05-05', tokenRaws: ['5 may'] },
  { name: 'mar 3 is a date', rule: 'date-ambiguous', input: 'x mar 3', title: 'x', scheduledFor: '2027-03-03', tokenRaws: ['mar 3'] },
  { name: 'sep 20 is a date', rule: 'date-ambiguous', input: 'x sep 20', title: 'x', scheduledFor: '2027-09-20', tokenRaws: ['sep 20'] },
  { name: 'a weekday followed by a day number is not a weekday', rule: 'date-ambiguous', input: 'meet sun 5', title: 'meet sun 5', tokenRaws: [] },
  { name: 'a weekday before a full date: the date wins', rule: 'date-ambiguous', input: 'x sun 5 nov', title: 'x sun', scheduledFor: '2026-11-05', tokenRaws: ['5 nov'] },
  { name: 'two weekdays: the first wins', rule: 'date-order', input: 'mon tue', title: 'tue', scheduledFor: '2026-10-19', tokenRaws: ['mon'] },
  { name: 'tomorrow someday: the first wins', rule: 'date-order', input: 'tomorrow someday', title: 'someday', scheduledFor: '2026-10-19', tokenRaws: ['tomorrow'] },
  { name: 'someday tomorrow: the first wins', rule: 'date-order', input: 'someday tomorrow', title: 'tomorrow', someday: true, tokenRaws: ['someday'] },
  { name: 'dismissing the first lets the second win', rule: 'date-order', input: 'x tomorrow today', dismissed: ['date:tomorrow:1'], title: 'x tomorrow', scheduledFor: '2026-10-18', tokenRaws: ['today'] },
  { name: 'dismissed multi-word date stays in the title', rule: 'date-order', input: 'x in 3 days', dismissed: ['date:in 3 days:1'], title: 'x in 3 days', tokenRaws: [] },
  { name: 'dismissed someday stays in the title', rule: 'date-order', input: 'x someday', dismissed: ['someday:someday:1'], title: 'x someday', tokenRaws: [] },
  { name: 'a lone date word is the title', rule: 'date-order', input: 'tomorrow', title: 'tomorrow', tokenRaws: [] },
  { name: 'a lone multi-word date is the title', rule: 'date-order', input: 'next fri', title: 'next fri', tokenRaws: [] },
  { name: 'a date with only a tag leaves no title', rule: 'date-order', input: '#a tomorrow', title: '#a tomorrow', tokenRaws: [] },
  { name: 'a date window is cut by a token', rule: 'date-order', input: 'in 3 #x days', title: 'in 3 days', tags: ['x'], tokenRaws: ['#x'] },
];
