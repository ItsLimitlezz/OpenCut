import { uiSize } from '../handheld/uiMode';

/** Shared geometry for virtualized resource-library card grids. */
export const LIBRARY_CARD_GRID_METRICS = {
  cardWidth: uiSize(120, 165),
  rowHeight: uiSize(98, 142),
  columnGap: 10,
  rowGap: 10,
  overscanRows: 1,
} as const;
