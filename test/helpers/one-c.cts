import { OneC } from '../../nodes/OneC/OneC.node';
import type { OneCV2 } from '../../nodes/OneC/v2/OneCV2';
import type { OneCV3 } from '../../nodes/OneC/v3/OneCV3';
import { OneCTrigger } from '../../nodes/OneCTrigger/OneCTrigger.node';
import type { OneCTriggerV1 } from '../../nodes/OneCTrigger/OneCTriggerV1';
import type { OneCTriggerV2 } from '../../nodes/OneCTrigger/OneCTriggerV2';

/** Versions 1 and 2 of the node, which are one class. */
export const oneCV2 = new OneC().getNodeType(2) as OneCV2;
export const oneCV3 = new OneC().getNodeType(3) as OneCV3;
export const oneCTriggerV1 = new OneCTrigger().getNodeType(1) as OneCTriggerV1;
export const oneCTriggerV2 = new OneCTrigger().getNodeType(2) as OneCTriggerV2;
