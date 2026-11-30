// One bead, its comments, its agent and what quartermaster offers on it. `?id=`.
import { beadShow } from '../../utils/beads'

export default defineApi(event => beadShow(getQuery(event).id))
