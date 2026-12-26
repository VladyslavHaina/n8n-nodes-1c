import { OneC } from '../../nodes/OneC/OneC.node';
import type { OneCV2 } from '../../nodes/OneC/v2/OneCV2';
import type { OneCV3 } from '../../nodes/OneC/v3/OneCV3';

/** Versions 1 and 2 of the node, which are one class. */
export const oneCV2 = new OneC().getNodeType(2) as OneCV2;
export const oneCV3 = new OneC().getNodeType(3) as OneCV3;
