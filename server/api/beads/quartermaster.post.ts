// { id, action: 'dispatch' | 'resume' | 'resolve', force?, agent? }: quartermaster's
// command on the bead, asked first in the plugin's sheet.
import { beadQuartermaster } from '../../utils/beads'

export default defineApi((_event, body) => beadQuartermaster(body.id, body.action, { force: body.force, agent: body.agent }))
