import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attendance } from '../hac/data/attendance.js';

const page = (title) => `<table id="plnMain_cldAttendance" class="sg-asp-calendar"><tbody>
<tr><td colspan="7"><table><tbody><tr><td></td><td>December 2026</td><td></td></tr></tbody></table></td></tr>
<tr>${'<th>x</th>'.repeat(7)}</tr>
<tr><td>6</td><td>7</td><td>8</td><td>9</td><td>10</td><td title="${title}" style="width:14%;background-color:#FFCC99;">11</td><td>12</td></tr>
</tbody></table>
<div class="sg-clearfix">
<div><span style="background-color: #ffff00;"></span><span>Late</span></div>
<div><span style="background-color: #cc00cc;"></span><span>Illness</span></div>
</div>`;

const load = (title) => attendance({ get: async () => ({ data: page(title) }) }, 'https://hac.example/', { date: 'december-2026' });

test('attendance time lines do not shift the period/event pairs', async () => {
  for (const nl of ['\n', '&#13;', '&#13;&#10;']) {
    const { events } = await load(['2', 'Late', '8:51:00 AM', '3', 'Late', '12:05 PM', '7', 'Illness'].join(nl));
    assert.deepEqual(events, {
      '12/11/26': [
        { event: 'Late', periods: ['2', '3'], classes: [], color: '#ffff00' },
        { event: 'Illness', periods: ['7'], classes: [], color: '#cc00cc' },
      ],
    });
  }
});
