import { t } from '../../../i18n';
import type { GamepadTargetControl } from '../../../core/ui/input_bindings';

export interface GamepadTargetGroup {
  title: string;
  targets: ReadonlyArray<{ target: GamepadTargetControl; label: string }>;
}

/** Xbox controls grouped the way both gamepad binding editors present them. */
export function buildGamepadTargetGroups(): ReadonlyArray<GamepadTargetGroup> {
  const left = t('inputBindings.groupLeftStick');
  const right = t('inputBindings.groupRightStick');
  return [
    {
      title: left,
      targets: [
        { target: 'lyPos', label: `${left} · ${t('inputBindings.dirUp')}` },
        { target: 'lyNeg', label: `${left} · ${t('inputBindings.dirDown')}` },
        { target: 'lxNeg', label: `${left} · ${t('inputBindings.dirLeft')}` },
        { target: 'lxPos', label: `${left} · ${t('inputBindings.dirRight')}` },
      ],
    },
    {
      title: right,
      targets: [
        { target: 'ryPos', label: `${right} · ${t('inputBindings.dirUp')}` },
        { target: 'ryNeg', label: `${right} · ${t('inputBindings.dirDown')}` },
        { target: 'rxNeg', label: `${right} · ${t('inputBindings.dirLeft')}` },
        { target: 'rxPos', label: `${right} · ${t('inputBindings.dirRight')}` },
      ],
    },
    {
      title: t('inputBindings.groupTriggers'),
      targets: [
        { target: 'leftTrigger', label: 'LT (L2)' },
        { target: 'rightTrigger', label: 'RT (R2)' },
      ],
    },
    {
      title: t('inputBindings.groupDpad'),
      targets: [
        { target: 'dpadUp', label: t('inputBindings.dpadUp') },
        { target: 'dpadDown', label: t('inputBindings.dpadDown') },
        { target: 'dpadLeft', label: t('inputBindings.dpadLeft') },
        { target: 'dpadRight', label: t('inputBindings.dpadRight') },
      ],
    },
    {
      title: t('inputBindings.groupButtons'),
      targets: [
        { target: 'a', label: 'A (×)' },
        { target: 'b', label: 'B (○)' },
        { target: 'x', label: 'X (□)' },
        { target: 'y', label: 'Y (△)' },
        { target: 'lb', label: 'LB (L1)' },
        { target: 'rb', label: 'RB (R1)' },
        { target: 'ls', label: t('inputBindings.btnLeftStick') },
        { target: 'rs', label: t('inputBindings.btnRightStick') },
        { target: 'back', label: 'Back / Select' },
        { target: 'start', label: 'Start / Options' },
        { target: 'guide', label: 'Guide / Home' },
      ],
    },
  ];
}
