import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { BUILT_IN_MAP_COLOR_SCHEMES } from '@/features/map/theme/map-color-schemes';

import { MapColorSchemeRow } from '../map-color-scheme-row';

const mockSelect = jest.fn();
const mockSaveCustom = jest.fn();
const mockShare = jest.fn((_name: string, _json: string) => Promise.resolve(true));

jest.mock('@/features/map/theme/map-color-scheme-file', () => ({
  shareMapColorScheme: (name: string, json: string) => mockShare(name, json),
}));

jest.mock('@/global.css', () => ({}));
jest.mock('@/features/map/hooks/use-map-color-scheme', () => {
  const schemes = jest.requireActual('@/features/map/theme/map-color-schemes')
    .BUILT_IN_MAP_COLOR_SCHEMES as { id: string }[];
  return {
    useMapColorScheme: () => ({
      customJson: '{}',
      saveCustom: mockSaveCustom,
      schemes,
      select: mockSelect,
      selectedId: 'tokyo',
      // A real scheme, not a stub: the row's own `useTheme()` now retints the app's chrome from
      // whatever palette is selected, so a `selected` without light/dark palettes no longer
      // renders at all.
      selected: schemes.find((scheme) => scheme.id === 'tokyo'),
    }),
  };
});

describe('MapColorSchemeRow', () => {
  let renderer: ReactTestRenderer;

  afterEach(() => {
    act(() => renderer?.unmount());
    jest.clearAllMocks();
  });

  function render() {
    act(() => {
      renderer = create(<MapColorSchemeRow />);
    });
    return renderer.root.findAll((node) => node.props.accessibilityRole === 'radio', {
      deep: false,
    });
  }

  it('offers every built-in scheme and marks the active one', () => {
    const options = render();

    expect(options).toHaveLength(BUILT_IN_MAP_COLOR_SCHEMES.length);
    expect(
      BUILT_IN_MAP_COLOR_SCHEMES.every(
        (scheme) => renderer.root.findAllByProps({ testID: `${scheme.id}-map-preview` }).length > 0
      )
    ).toBe(true);
    expect(
      options.find((option) => option.props.accessibilityState.selected)?.props.accessibilityLabel
    ).toBe('Tokyo map colors');
  });

  it('selects a scheme from settings', () => {
    const options = render();
    const marrakesh = options.find(
      (option) => option.props.accessibilityLabel === 'Marrakesh map colors'
    );

    act(() => marrakesh?.props.onPress());

    expect(mockSelect).toHaveBeenCalledWith('marrakesh');
  });

  it('opens the custom palette importer', () => {
    render();
    const importButton = renderer.root.findByProps({
      accessibilityLabel: 'Import custom map palette',
    });

    act(() => importButton.props.onPress());

    expect(
      renderer.root.findByProps({ accessibilityLabel: 'Custom map palette JSON' })
    ).toBeTruthy();
  });

  it('exports the selected scheme as importable JSON on the share sheet', async () => {
    render();
    const exportButton = renderer.root.findByProps({
      accessibilityLabel: 'Export Tokyo map palette',
    });

    await act(async () => exportButton.props.onPress());

    expect(mockShare).toHaveBeenCalledTimes(1);
    const [name, json] = mockShare.mock.calls[0]!;
    expect(name).toBe('Tokyo');
    expect(JSON.parse(json).name).toBe('Tokyo');
  });
});
