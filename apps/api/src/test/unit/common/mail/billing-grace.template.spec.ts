jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.example.test/hq' }));

import { renderBillingGraceMail } from '../../../../common/mail/templates/billing-grace.template.js';

/** ALY-380 AC-15: reason, date and the way to fix it, without a button or a link. */
describe('the notice that the grace started', () => {
  const now = new Date('2027-01-10T12:00:00Z');
  const readOnlyAt = new Date('2027-01-17T09:30:00Z');
  const render = (changes = {}, at = now) => renderBillingGraceMail({ tenantName: 'Acme', reason: 'payment_failed', readOnlyAt, ...changes }, at);

  it('says that a payment failed, until when everything works, and what to do', () => {
    const mail = render();
    expect(mail.subject).toBe('A payment failed for Acme on Allye');
    expect(mail.text).toContain('A payment for the Team plan of Acme failed. Everything keeps working until January 17, 2027 at 9:30 AM UTC. After that the organization is read-only');
    expect(mail.text).toContain('Nothing is deleted.');
    expect(mail.text).toContain('go to Settings, then Plan and usage, and update the card');
  });

  it('says that the subscription ended, and names Free', () => {
    const mail = render({ reason: 'cancelled' });
    expect(mail.subject).toBe('The subscription ended for Acme on Allye');
    expect(mail.text).toContain('The subscription of the Team plan of Acme ended.');
    expect(mail.text).toContain('subscribe again. If you are the only person, you can also move to Free there.');
  });

  it('does not promise time that is already over', () => {
    const { text } = render({}, new Date('2027-01-18T00:00:00Z'));
    expect(text).toContain('Since January 17, 2027 at 9:30 AM UTC the organization is read-only');
    expect(text).not.toContain('Everything keeps working');
  });

  it('has no link and no button; a name cannot bring one or any markup', () => {
    for (const tenantName of ['Acme', undefined, 'pay at evil.example.com', '<b>x</b>']) {
      const mail = render({ tenantName });
      expect(mail.html).not.toMatch(/<a\b|evil|<b>x/i);
      expect(mail.text).not.toMatch(/https?:|www\.|evil/);
    }
    expect(render({ tenantName: undefined }).text).toContain('the Team plan of your organization failed');
  });
});
