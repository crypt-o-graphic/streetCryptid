import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { CryptidThemes } from '@/constants/cryptid-theme';

import type { MapLayerId } from '../../core/map-layers';
import { MapLayersControl } from '../map-layers-control';

jest.mock('expo-symbols', () => ({
  SymbolView: () => null,
}));
jest.mock('@/global.css', () => ({}));

const layers = {
  exploration: true,
  highways: true,
  transit: false,
  structures: true,
  peaks: true,
};

describe('MapLayersControl', () => {
  let renderer: ReactTestRenderer;

  afterEach(() => {
    act(() => renderer?.unmount());
  });

  const expand = (onChange: (layer: MapLayerId, enabled: boolean) => void) => {
    act(() => {
      renderer = create(
        <MapLayersControl
          expanded
          footprints
          layers={layers}
          onChange={onChange}
          onExpandedChange={jest.fn()}
          opens="down"
          theme={CryptidThemes.daybreak}
        />
      );
    });
  };

  it('keeps the panel collapsed until the layers button is pressed', () => {
    const onExpandedChange = jest.fn();
    act(() => {
      renderer = create(
        <MapLayersControl
          expanded={false}
          footprints
          layers={layers}
          onChange={jest.fn()}
          onExpandedChange={onExpandedChange}
          opens="down"
          theme={CryptidThemes.daybreak}
        />
      );
    });

    expect(renderer.root.findAllByProps({ accessibilityLabel: 'Highways layer' })).toHaveLength(0);

    act(() => renderer.root.findByProps({ accessibilityLabel: 'Map layers' }).props.onPress());
    expect(onExpandedChange).toHaveBeenCalledWith(true);
  });

  // The panel is a popover, and its open state belongs to the screen: only the screen can see the
  // tap on the map (or the drawer, or Settings) that should put it away.
  it('asks to close when its own button is pressed again', () => {
    const onExpandedChange = jest.fn();
    act(() => {
      renderer = create(
        <MapLayersControl
          expanded
          footprints
          layers={layers}
          onChange={jest.fn()}
          onExpandedChange={onExpandedChange}
          opens="down"
          theme={CryptidThemes.daybreak}
        />
      );
    });

    act(() => renderer.root.findByProps({ accessibilityLabel: 'Map layers' }).props.onPress());
    expect(onExpandedChange).toHaveBeenCalledWith(false);
  });

  it.each([
    ['down', 'Map layers'],
    ['up', 'Peaks layer'],
  ] as const)('opens %s from its button', (opens, first) => {
    act(() => {
      renderer = create(
        <MapLayersControl
          expanded
          footprints
          layers={layers}
          onChange={jest.fn()}
          onExpandedChange={jest.fn()}
          opens={opens}
          theme={CryptidThemes.daybreak}
        />
      );
    });
    const labels = renderer.root
      .findAll((node) => typeof node.props.accessibilityLabel === 'string')
      .map((node) => node.props.accessibilityLabel as string);
    const button = labels.indexOf('Map layers');
    const peaks = labels.indexOf('Peaks layer');
    expect(button < peaks ? 'Map layers' : 'Peaks layer').toBe(first);
  });

  it('toggles the highways layer off', () => {
    const onChange = jest.fn();
    expand(onChange);

    const row = renderer.root.findByProps({ accessibilityLabel: 'Highways layer' });
    expect(row.props.accessibilityState).toEqual({ checked: true });

    act(() => row.props.onPress());
    expect(onChange).toHaveBeenCalledWith('highways', false);
  });

  it('toggles the footprints layer off', () => {
    const onChange = jest.fn();
    expand(onChange);

    act(() =>
      renderer.root.findByProps({ accessibilityLabel: 'Footprints layer' }).props.onPress()
    );
    expect(onChange).toHaveBeenCalledWith('exploration', false);
  });

  it('has no footprints layer to toggle when Footprints is switched off', () => {
    act(() => {
      renderer = create(
        <MapLayersControl
          expanded
          footprints={false}
          layers={layers}
          onChange={jest.fn()}
          onExpandedChange={jest.fn()}
          opens="down"
          theme={CryptidThemes.daybreak}
        />
      );
    });
    expect(renderer.root.findAllByProps({ accessibilityLabel: 'Footprints layer' })).toHaveLength(
      0
    );
    expect(renderer.root.findByProps({ accessibilityLabel: 'Peaks layer' })).toBeTruthy();
  });

  it('toggles the transit layer on', () => {
    const onChange = jest.fn();
    expand(onChange);

    const row = renderer.root.findByProps({ accessibilityLabel: 'Transit layer' });
    expect(row.props.accessibilityState).toEqual({ checked: false });

    act(() => row.props.onPress());
    expect(onChange).toHaveBeenCalledWith('transit', true);
  });

  it('toggles the buildings layer off', () => {
    const onChange = jest.fn();
    expand(onChange);

    const row = renderer.root.findByProps({ accessibilityLabel: 'Buildings layer' });
    expect(row.props.accessibilityState).toEqual({ checked: true });

    act(() => row.props.onPress());
    expect(onChange).toHaveBeenCalledWith('structures', false);
  });

  it('toggles the peaks layer off', () => {
    const onChange = jest.fn();
    expand(onChange);

    const row = renderer.root.findByProps({ accessibilityLabel: 'Peaks layer' });
    expect(row.props.accessibilityState).toEqual({ checked: true });

    act(() => row.props.onPress());
    expect(onChange).toHaveBeenCalledWith('peaks', false);
  });
});
