/**
 * Sample inbound support tickets for the autonomous worker example.
 *
 * Hand-picked to exercise every branch of the router/classifier:
 *  - clear refund / technical / sales / feedback cases,
 *  - one ticket no category covers (lands as `missing` → backlog),
 *  - one greeting that needs no agent (lands as `direct`).
 *
 * `id` doubles as the Convoy `sessionId` (each ticket is its own session).
 */

export interface Ticket {
  id: string;
  body: string;
}

export const TICKETS: Ticket[] = [
  {
    id: 'TKT-1001',
    body: "I was charged twice for order #5567 last week. Please refund the duplicate payment.",
  },
  {
    id: 'TKT-1002',
    body: "The mobile app crashes on launch since the latest update — I get a white screen and an error code 500.",
  },
  {
    id: 'TKT-1003',
    body: "We're a 40-person team evaluating your Pro plan. Can someone walk us through volume pricing and a demo?",
  },
  {
    id: 'TKT-1004',
    body: "Just wanted to say the new dashboard is gorgeous and the dark mode is a huge improvement. Great work!",
  },
  {
    id: 'TKT-1005',
    body: "Could you ship my package to the International Space Station and have an astronaut hand-deliver it?",
  },
  {
    id: 'TKT-1006',
    body: "Hello there! Good morning, just saying hi.",
  },
];
