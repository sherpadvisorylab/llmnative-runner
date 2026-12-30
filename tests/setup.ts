import '@testing-library/jest-dom/vitest';
import { beforeEach } from 'vitest';
import { installListings, resetListings } from './support/listings';

installListings();
beforeEach(() => resetListings());
