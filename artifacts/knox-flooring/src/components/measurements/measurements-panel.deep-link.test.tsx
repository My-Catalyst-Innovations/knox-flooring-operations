import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ loading: true, records: [] as any[], confirm: vi.fn(() => false) }));
vi.mock('wouter', () => ({ useLocation: () => ['/leads/lead-a', vi.fn()], useSearch: () => 'tab=project&detail=Measurements&editMeasurement=measurement-a' }));
vi.mock('@/contexts/auth', () => ({ useAuth: () => ({ user: { id: 'fictional-owner', role: 'owner' } }) }));
vi.mock('@/hooks/use-store', () => ({
  useMeasurements: () => ({ measurements: fixture.records, allowed: true, isLoading: fixture.loading, refetch: vi.fn() }),
  useMeasureSquareStatus: () => ({ status: { configured: false }, isLoading: false }),
}));
vi.mock('@workspace/api-client-react', () => ({ useListProducts: () => ({ data: [] }), getListProductsQueryKey: () => ['products'] }));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/operations', () => ({ operation: vi.fn(), useOperation: () => ({ data: [] }), useRefreshOperations: () => vi.fn(), currency: (n: number) => `$${n.toFixed(2)}`, quantity: String }));
import { MeasurementsPanel } from '@/components/measurements/measurements-panel';
afterEach(cleanup);
it('a delayed deep-link measurement must not overwrite a user-opened dirty Add Measurement form', async () => {
  vi.spyOn(window, 'confirm').mockImplementation(fixture.confirm);
  const page = render(<MeasurementsPanel scope={{ leadId: 'lead-a' }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Add Measurement' }));
  fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'My unfinished new measurement' } });
  expect(screen.getByLabelText('Label')).toHaveValue('My unfinished new measurement');
  fixture.records = [{ id: 'measurement-a', leadId: 'lead-a', label: 'Previously saved source', updatedAt: '2026-12-09T12:00:00.000Z', createdAt: '2026-12-09T12:00:00.000Z', measuredDate: '2026-12-09', totalSqft: 120, total: 0, products: [], rooms: [{ name: 'Saved Room', lengthFt: 10, widthFt: 12, sqft: 120 }], source: 'Manual', syncStatus: 'pending' }];
  fixture.loading = false;
  page.rerender(<MeasurementsPanel scope={{ leadId: 'lead-a' }} />);
  await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('My unfinished new measurement'));
  expect(fixture.confirm).not.toHaveBeenCalled();
  // Refusing an intentional close keeps the dirty form; accepting it lets the
  // originally requested editor open without any silent discard or write.
  fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
  expect(fixture.confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText('Label')).toHaveValue('My unfinished new measurement');
  fixture.confirm.mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: /^Cancel$/ }));
  await waitFor(() => expect(screen.getByLabelText('Label')).toHaveValue('Previously saved source'));
  expect(screen.getByRole('button', { name: 'Save Changes' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'My reviewed source edit' } });
  fixture.records = [{ ...fixture.records[0], label: 'Later server refresh' }];
  page.rerender(<MeasurementsPanel scope={{ leadId: 'lead-a' }} />);
  expect(screen.getByLabelText('Label')).toHaveValue('My reviewed source edit');
});
