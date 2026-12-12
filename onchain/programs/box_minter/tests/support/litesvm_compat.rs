#![allow(dead_code)]

use litesvm::{error::LiteSVMError, types::TransactionResult};
use solana_program_runtime::invoke_context::BuiltinFunctionRegisterer;
use solana_sdk::{account::Account, hash::Hash, pubkey::Pubkey, transaction::Transaction};
use std::path::Path;

pub struct LiteSVM(litesvm::LiteSVM);

impl LiteSVM {
    pub fn new() -> Self {
        Self(litesvm::LiteSVM::new())
    }

    pub fn with_sigverify(self, value: bool) -> Self {
        Self(self.0.with_sigverify(value))
    }

    pub fn with_transaction_history(self, capacity: usize) -> Self {
        Self(self.0.with_transaction_history(capacity))
    }

    pub fn add_program_from_file(
        &mut self,
        id: Pubkey,
        path: impl AsRef<Path>,
    ) -> Result<(), LiteSVMError> {
        self.0
            .add_program_from_file(svm_address::Address::new_from_array(id.to_bytes()), path)
    }

    pub fn add_program(&mut self, id: Pubkey, bytes: &[u8]) -> Result<(), LiteSVMError> {
        self.0
            .add_program(svm_address::Address::new_from_array(id.to_bytes()), bytes)
    }

    pub fn add_builtin(&mut self, id: Pubkey, builtin: BuiltinFunctionRegisterer) {
        self.0
            .add_builtin(svm_address::Address::new_from_array(id.to_bytes()), builtin);
    }

    pub fn set_account(&mut self, address: Pubkey, account: Account) -> Result<(), LiteSVMError> {
        self.0.set_account(
            svm_address::Address::new_from_array(address.to_bytes()),
            svm_account::Account {
                lamports: account.lamports,
                data: account.data,
                owner: svm_address::Address::new_from_array(account.owner.to_bytes()),
                executable: account.executable,
                rent_epoch: account.rent_epoch,
            },
        )
    }

    pub fn get_account(&self, address: &Pubkey) -> Option<Account> {
        self.0
            .get_account(&svm_address::Address::new_from_array(address.to_bytes()))
            .map(|account| Account {
                lamports: account.lamports,
                data: account.data,
                owner: Pubkey::new_from_array(account.owner.to_bytes()),
                executable: account.executable,
                rent_epoch: account.rent_epoch,
            })
    }

    pub fn minimum_balance_for_rent_exemption(&self, size: usize) -> u64 {
        self.0.minimum_balance_for_rent_exemption(size)
    }

    pub fn latest_blockhash(&self) -> Hash {
        Hash::new_from_array(self.0.latest_blockhash().to_bytes())
    }

    pub fn send_transaction(&mut self, transaction: Transaction) -> TransactionResult {
        let header = transaction.message.header;
        let message = svm_message::legacy::Message {
            header: svm_message::MessageHeader {
                num_required_signatures: header.num_required_signatures,
                num_readonly_signed_accounts: header.num_readonly_signed_accounts,
                num_readonly_unsigned_accounts: header.num_readonly_unsigned_accounts,
            },
            account_keys: transaction
                .message
                .account_keys
                .into_iter()
                .map(|key| svm_address::Address::new_from_array(key.to_bytes()))
                .collect(),
            recent_blockhash: svm_hash::Hash::new_from_array(
                transaction.message.recent_blockhash.to_bytes(),
            ),
            instructions: transaction
                .message
                .instructions
                .into_iter()
                .map(
                    |instruction| svm_message::compiled_instruction::CompiledInstruction {
                        program_id_index: instruction.program_id_index,
                        accounts: instruction.accounts,
                        data: instruction.data,
                    },
                )
                .collect(),
        };
        self.0
            .send_transaction(svm_transaction::versioned::VersionedTransaction {
                signatures: transaction
                    .signatures
                    .into_iter()
                    .map(|signature| {
                        svm_signature::Signature::from(
                            <[u8; 64]>::try_from(signature.as_ref()).unwrap(),
                        )
                    })
                    .collect(),
                message: svm_message::VersionedMessage::Legacy(message),
            })
    }
}
