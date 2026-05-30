import { MEMORY_RECALL_QUICK_IMAGE_POOL } from './memory-recall-quick-image-pool';

/** Same built-in pictures as Memory Recall quick mode (`assets/memory-recall/*.png`). */
export const MEMORY_FLIP_IMAGE_POOL = MEMORY_RECALL_QUICK_IMAGE_POOL;

/** Memory Flip samples 4 symbols per round (8 cards = 4 pairs). */
export const MEMORY_FLIP_PAIR_COUNT = 4;
export const MEMORY_FLIP_CARD_COUNT = MEMORY_FLIP_PAIR_COUNT * 2;
