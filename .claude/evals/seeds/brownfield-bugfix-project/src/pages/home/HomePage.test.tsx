import {render, screen} from '@testing-library/react'
import {expect, test} from 'vitest'

import {HomePage} from './HomePage'

test('홈 화면은 제목과 오늘 날짜를 보여 준다', () => {
  render(<HomePage />)
  expect(screen.getByRole('heading', {level: 1, name: '홈'})).toBeInTheDocument()
  expect(screen.getByText(/^\d{4}-\d{2}-\d{2}$/)).toBeInTheDocument()
})
