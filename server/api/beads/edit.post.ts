// { id, action: 'labels', add?, remove? } | { id, action: 'note' | 'comment', text } | { id, action: 'close' | 'reopen' }
import { beadEdit } from '../../utils/beads'

export default defineApi((_event, body) => beadEdit(body.id, body))
