import { createFactGuard, inventedClaims, tidyRewrite } from './reply-facts';

// The check's model, scripted: what the forced call answers, and what the
// plain rewrite writes.
const script: { args?: unknown; rewrite: string; fail?: boolean } = {
  rewrite: '',
};
const calls: string[] = [];
jest.mock('./reply-agent', () => ({
  chatModel: () => ({
    bindTools: () => ({
      invoke: () => {
        calls.push('check');
        if (script.fail) return Promise.reject(new Error('timeout'));
        return Promise.resolve({
          tool_calls: script.args ? [{ args: script.args }] : [],
        });
      },
    }),
    invoke: () => {
      calls.push('rewrite');
      return Promise.resolve({ text: script.rewrite });
    },
  }),
}));

const source = {
  business: 'Burger Bros. Delivery inside Dhaka only. Open 12pm to 11pm.',
  notes: 'Current date and time: Sunday 29 November 2026, 13:00.',
  results: [],
  chat: [],
  customerText: 'Can I eat there?',
};
const REPLY = 'Yes, walk-ins are welcome! We deliver inside Dhaka too.';

describe('the claims the check judged invented', () => {
  it('keeps only the ones marked invented', () => {
    expect(
      inventedClaims([
        { claim: 'walk-ins welcome', invented: true },
        { claim: 'delivers inside Dhaka', invented: false },
        { claim: 'open now (supported)', invented: 'true' },
        null,
        { claim: '  ', invented: true },
      ]),
    ).toEqual(['walk-ins welcome']);
  });

  it('is null when the answer has no list', () => {
    expect(inventedClaims(undefined)).toBeNull();
    expect(inventedClaims('none')).toBeNull();
  });
});

describe('tidying a rewrite', () => {
  it('drops the markup the model wrapped it in and [removed] marks', () => {
    expect(
      tidyRewrite(
        'Price on request. Ask us. Open 11am to 9pm.',
        'Price on request. [removed] Open 11am to 9pm.</reply>\n</invoke>',
      ),
    ).toBe('Price on request. Open 11am to 9pm.');
  });

  it('drops list items the cut left empty or with only their label', () => {
    const original =
      'Tips:\n- **Patch test:** try it first\n- Avoid cold drinks\n- **Tell us:** about allergies';
    expect(
      tidyRewrite(original, 'Tips:\n- **Patch test:**\n- \n- **Tell us:** about allergies'),
    ).toBe('Tips:\n- **Tell us:** about allergies');
  });

  it('drops the line that introduced a list the cut took whole', () => {
    const original =
      'Sensitive skin can react.\nA few tips:\n- Patch test first\n- Use sunscreen\n\nSend your name to book.';
    expect(
      tidyRewrite(original, 'Sensitive skin can react.\nA few tips:\n\nSend your name to book.'),
    ).toBe('Sensitive skin can react.\n\nSend your name to book.');
    // Kept while a list still follows it.
    expect(
      tidyRewrite(original, 'Sensitive skin can react.\nA few tips:\n- Use sunscreen\n\nSend your name to book.'),
    ).toBe('Sensitive skin can react.\nA few tips:\n- Use sunscreen\n\nSend your name to book.');
  });

  it('leaves lines the reply already had, labels included', () => {
    const original = 'Our range:\n- *Delivery:*\n  - Dhaka 70 Tk';
    expect(tidyRewrite(original, original)).toBe(original);
  });

  it('starts a sentence the cut left with a small letter with a capital', () => {
    expect(
      tidyRewrite(
        'No refunds. Exchanges are for a size. so if you like, I can help.',
        'No refunds. if you like, I can help.',
      ),
    ).toBe('No refunds. If you like, I can help.');
  });

  it("refuses an empty rewrite, or one that grew into a different message", () => {
    expect(tidyRewrite(REPLY, '  ')).toBe('');
    expect(tidyRewrite('Hi', `Hi ${'x'.repeat(400)}`)).toBe('');
  });
});

describe('the fact check', () => {
  beforeEach(() => {
    calls.length = 0;
    script.args = undefined;
    script.rewrite = '';
    script.fail = false;
  });

  it('sends the reply as it was when nothing is invented', async () => {
    const guard = createFactGuard('key');
    script.args = {
      checks: [{ claim: 'delivers inside Dhaka', invented: false }],
      reply: 'Something else entirely.',
    };
    expect(await guard(REPLY, source)).toEqual({ text: REPLY, invented: [] });
  });

  it('takes out what was invented', async () => {
    const guard = createFactGuard('key');
    script.args = {
      checks: [{ claim: 'walk-ins welcome', invented: true }],
      reply: "I don't have information on dining in. We deliver inside Dhaka.",
    };
    expect(await guard(REPLY, source)).toEqual({
      text: "I don't have information on dining in. We deliver inside Dhaka.",
      invented: ['walk-ins welcome'],
    });
    expect(calls).toEqual(['check']);
  });

  it('asks for a plain rewrite when the check copied the reply unchanged', async () => {
    const guard = createFactGuard('key');
    script.args = {
      checks: [{ claim: 'walk-ins welcome', invented: true }],
      reply: REPLY,
    };
    script.rewrite = "I don't have information on dining in. We deliver inside Dhaka too.";
    const checked = await guard(REPLY, source);
    expect(calls).toEqual(['check', 'rewrite']);
    expect(checked.text).toBe(script.rewrite);
  });

  it('sends the reply as it was when the check fails or no rewrite comes', async () => {
    const guard = createFactGuard('key');
    script.fail = true;
    expect(await guard(REPLY, source)).toMatchObject({
      text: REPLY,
      invented: 'unchecked',
    });
    script.fail = false;
    script.args = { checks: [{ claim: 'walk-ins', invented: true }], reply: '' };
    script.rewrite = '';
    expect(await guard(REPLY, source)).toMatchObject({
      text: REPLY,
      invented: 'unchecked',
    });
    script.args = { reply: 'no list' };
    expect(await guard(REPLY, source)).toMatchObject({
      text: REPLY,
      invented: 'unchecked',
    });
  });

  it('never checks an empty reply', async () => {
    const guard = createFactGuard('key');
    expect(await guard('  ', source)).toEqual({ text: '  ', invented: [] });
    expect(calls).toEqual([]);
  });
});
