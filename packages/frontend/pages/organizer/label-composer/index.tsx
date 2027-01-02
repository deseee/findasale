import PickSaleFor from '../../../components/PickSaleFor';

const LabelComposerPickSale = () => (
  <PickSaleFor
    heading="Print price labels"
    self="/organizer/label-composer"
    hrefFor={(saleId) => `/organizer/label-composer/${saleId}`}
  />
);

export default LabelComposerPickSale;
