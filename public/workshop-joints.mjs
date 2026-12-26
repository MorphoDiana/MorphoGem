// Source positions in meters. Each row contains a name, parent index and local translation.
export const joints=[
  ['Hips',-1,0,.95,0], ['Spine',0,0,.13,0], ['Chest',1,0,.2,0],
  ['Neck',2,0,.22,0], ['Head',3,0,.11,0],
  ['LeftUpperArm',2,.19,.16,0], ['LeftLowerArm',5,.29,0,0], ['LeftHand',6,.25,0,0],
  ['RightUpperArm',2,-.19,.16,0], ['RightLowerArm',8,-.29,0,0], ['RightHand',9,-.25,0,0],
  ['LeftUpperLeg',0,.095,-.045,0], ['LeftLowerLeg',11,0,-.425,0], ['LeftFoot',12,0,-.4,0],
  ['RightUpperLeg',0,-.095,-.045,0], ['RightLowerLeg',14,0,-.425,0], ['RightFoot',15,0,-.4,0],
];
export const jointNames=joints.map(j=>j[0]);
