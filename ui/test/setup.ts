import { configure } from '@testing-library/react';

// The CI runners are sometimes slow: the default one second for findBy* made unrelated tests fail now and then.
configure({ asyncUtilTimeout: 5000 });
