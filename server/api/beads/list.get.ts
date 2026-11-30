// The hub's beads for the Beads plugin (server/utils/beads.ts). `?fresh=1`: read now.
import { beadsList } from '../../utils/beads'

export default defineApi(event => beadsList(getQuery(event).fresh === '1'))
