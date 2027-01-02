import PickSaleFor from '../../../components/PickSaleFor';

const TrailsPickSale = () => (
  <PickSaleFor
    heading="Treasure trails"
    self="/organizer/trails"
    hrefFor={(saleId) => `/organizer/trails/${saleId}`}
  />
);

export default TrailsPickSale;
