<?php

namespace USS\Accelerator\Cli\Command;

use Symfony\Component\Console\Command\Command;
use Symfony\Component\Console\Input\InputInterface;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Console\Output\OutputInterface;
use Symfony\Component\Console\Style\SymfonyStyle;
use USS\Accelerator\Service\Shout\SiropuImportService;

use function array_diff, array_values, implode, in_array, is_array, str_starts_with, strtolower, trim;

/**
 * php cmd.php uss-acc:shoutbox-import [--dry-run] [--no-shouts] [--no-bans] [--no-permissions]
 *                                     [--no-widgets] [--force=<part>]...
 *
 * One-time import from Siropu Shoutbox (Service\Shout\SiropuImportService).  Run it while Siropu is still
 * installed (its table and xf_user column must exist), before disabling it.  Each part runs once; a
 * second run reports "<part>_done" unless that part is forced.  Exit code 0 unless an error occurred.
 * Output is plain English (core CLI convention, no phrases).
 */
class ShoutboxImport extends Command
{
	#[\Override]
	protected function configure(): void
	{
		$this
			->setName('uss-acc:shoutbox-import')
			->setDescription('Imports recent shouts, active bans, permissions and widgets from Siropu Shoutbox into the USS Accelerator shoutbox.')
			->addOption(
				'dry-run',
				null,
				InputOption::VALUE_NONE,
				'Count what would be imported without writing anything.'
			)
			->addOption('no-shouts', null, InputOption::VALUE_NONE, 'Do not import shouts.')
			->addOption('no-bans', null, InputOption::VALUE_NONE, 'Do not import bans.')
			->addOption('no-permissions', null, InputOption::VALUE_NONE, 'Do not copy permissions.')
			->addOption('no-widgets', null, InputOption::VALUE_NONE, 'Do not convert widgets.')
			->addOption(
				'force',
				null,
				InputOption::VALUE_REQUIRED | InputOption::VALUE_IS_ARRAY,
				'Run this part again although it already ran (shouts, bans, permissions or widgets; repeatable).'
			);
	}

	#[\Override]
	protected function execute(InputInterface $input, OutputInterface $output): int
	{
		$io = new SymfonyStyle($input, $output);

		$force = [];
		$forceInput = $input->getOption('force');
		foreach (is_array($forceInput) ? $forceInput : [] AS $part)
		{
			$part = strtolower(trim((string) $part));
			if (!in_array($part, SiropuImportService::PARTS, true))
			{
				$io->error("Unknown part '$part'. Use one of: " . implode(', ', SiropuImportService::PARTS) . '.');

				return Command::FAILURE;
			}
			$force[] = $part;
		}

		$skip = [];
		foreach (SiropuImportService::PARTS AS $part)
		{
			if ($input->getOption('no-' . $part))
			{
				$skip[] = $part;
			}
		}

		$dryRun = (bool) $input->getOption('dry-run');

		try
		{
			/** @var SiropuImportService $importer */
			$importer = \XF::app()->service(SiropuImportService::class);
			$result = $importer->run([
				'dryRun' => $dryRun,
				'skip' => $skip,
				'force' => array_values(array_diff($force, $skip)),
			]);
		}
		catch (\Throwable $e)
		{
			\XF::logException($e, false, 'USS Accelerator: ');
			$io->error('Import failed: ' . $e->getMessage());

			return Command::FAILURE;
		}

		if (in_array('siropu_absent', $result['skipped'], true))
		{
			$io->note('Siropu Shoutbox data was not found (table xf_siropu_shoutbox_shout is missing). Nothing to import.');

			return Command::SUCCESS;
		}

		$rows = [];
		foreach (SiropuImportService::PARTS AS $part)
		{
			$rows[] = [$part, $result[$part], $this->describe($part, $result['skipped'], $dryRun)];
		}

		$io->table(['Part', 'Count', 'Note'], $rows);

		if ($dryRun)
		{
			$io->note('Dry run: nothing was written.');
		}
		else
		{
			$io->success('Import finished.');
		}

		return Command::SUCCESS;
	}

	/**
	 * @param list<string> $skipped
	 */
	protected function describe(string $part, array $skipped, bool $dryRun): string
	{
		foreach ($skipped AS $reason)
		{
			if (!str_starts_with($reason, $part . '_'))
			{
				continue;
			}

			return match ($reason)
			{
				$part . '_off' => 'skipped (option --no-' . $part . ')',
				$part . '_done' => 'already imported (use --force=' . $part . ' to run again)',
				'shouts_exist' => 'skipped: the shoutbox already has shouts',
				'bans_absent' => 'skipped: Siropu ban column not found',
				default => $reason,
			};
		}

		return $dryRun ? 'would be imported' : 'imported';
	}
}
