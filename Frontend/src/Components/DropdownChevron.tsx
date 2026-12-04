import { motion } from 'framer-motion';
import { ChevronDown } from 'lucide-react';

export default function DropdownChevron({ open }: { open: boolean }) {
  return (
    <motion.span
      aria-hidden
      className="inline-flex items-center"
      animate={{ rotate: open ? 180 : 0 }}
      transition={{ type: 'spring', stiffness: 300, damping: 20 }}
    >
      <ChevronDown className="w-4 h-4" />
    </motion.span>
  );
}
